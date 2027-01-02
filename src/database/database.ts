import { constants, Database } from "bun:sqlite";
import { FAMILY_SQL, isFreighterFamily, sameAircraftFamily } from "../airlines/aircraft-families";
import {
  SHEET_CODE_TO_FAMILY,
  TYPE_DISPLAY,
  aircraftPagesFor,
  minTypeTails,
  tenantCopy,
} from "../airlines/aircraft-pages";
import {
  announcedSubfleets,
  serviceFromSec,
  subfleetsInService,
} from "../airlines/announced-subfleets";
import {
  CACHEABLE_FLIGHT_NUMBER,
  CANONICAL_FLIGHT_PERMALINK,
  canonicalPermalinkFor,
  inferSubfleet,
  isOperatorsOwnFlight,
  marketingFlightNumber,
  permalinkFlightNumber,
  rowFlightNumber,
  slotFlightKey,
  slotFlightPrefixes,
} from "../airlines/flight-number";
import { isPartnerNumber } from "../airlines/partner-numbers";
import { trackingMethod } from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineCode,
  type AirlineConfig,
  type LastUpdatedOwner,
  OBSERVED_WIFI_SOURCES,
  type ProgrammeExclusionReason,
  VERIFICATION_SOURCES,
  enabledAirlines,
  isOutsideProgramme,
  lastUpdatedOwner,
  looksLikeValidTailNumber,
  programTypeOf,
  programmeExclusionLabel,
  programmeExclusionReason,
  verifierReadsWifi,
  verifierSourceTag,
} from "../airlines/registry";
import { aircraftOnlySite } from "../airlines/starlink-basis";
import { conversionAnnouncedSec, conversionsFor, flownType } from "../airlines/type-conversions";
import { instrumentDatabase } from "../observability/db-timing";
import {
  COUNTERS,
  DISTRIBUTIONS,
  GAUGES,
  type SettleRule,
  metrics,
  normalizeAircraftType,
  normalizeAirlineTag,
  normalizeFleet,
  normalizeSettleRule,
  normalizeStarlinkStatus,
  normalizeWifiProvider,
} from "../observability/metrics";
import type {
  AdsbObservationRecord,
  AdsbSweepRecord,
  Aircraft,
  AirportDepartures,
  BodyClass,
  BtsMonthAggregates,
  FaaRegistryRow,
  FirstFlight,
  FleetAircraft,
  FleetAnchorRow,
  FleetCarrier,
  FleetDiscoveryStats,
  FleetFamily,
  FleetMovement,
  FleetPageData,
  FleetProgressRow,
  FleetProgressTailRow,
  FleetProgressTailState,
  FleetSource,
  FleetStats,
  FleetTail,
  Flight,
  InstallPace,
  InstallPaceWeek,
  LikelyShopExitRow,
  PipelineEventRow,
  RecentInstall,
  ReportedInstall,
  RouteSchedule,
  RouteScheduleRow,
  SecFilingRow,
  ShopExitRow,
  StarlinkStatus,
  WifiProvider,
} from "../types";
import type { AircraftTypePageData } from "../types";
import { airborneWindow, isAirborneAt } from "../utils/airborne-window";
import { airportCountry } from "../utils/airport-geo";
import { icaoToIata, isHandPlacedAirportPair } from "../utils/airport-tz";
import { DB_PATH } from "../utils/constants";
import { excludeMassWriteDays } from "../utils/install-rate";
import type { JobStampStore } from "../utils/job-runner";
import { debug, info, error as logError, warn } from "../utils/logger";
import { workbookStation } from "../utils/mod-stations";
import { isAirportCode, plainOperatorName, plainTypeName } from "../utils/outside-text";
import { utcToday } from "../utils/sheet-mod-note";
import { oldestSheetDay } from "../utils/sheet-stamp";
import { requestMemo } from "../utils/ttl-cache";
import { reportOddSheetCell, sheetTabKey } from "../utils/utils";
import {
  ADSB_FLIGHT_DRAW_RETENTION_DAYS,
  ensureAdsbFlightDrawsTable,
  getAdsbFlightDrawsOfTail,
} from "./adsb-flight-draws";
import {
  ASSIGNMENT_LOG_DDL,
  cantFlyBothSql,
  departureLocalDate,
  logFlightAssignments,
  pruneAssignmentLog,
  withdrawReplacedLegs,
  withdrawTailLegsAhead,
} from "./assignment-log";
import { CANCELLED_DEPARTURES_DDL, notePlaneCancellations } from "./cancelled-departures";
import { utcDay } from "./chart-bounds";
import { COUNTED_PLANES_DDL, noteCountedPlanes, settleCountedDates } from "./counted-dates";
import { DAY_AHEAD_ANSWERS_DDL } from "./day-ahead-answers";
import {
  BASELINE_RECHECK_DAYS,
  type CadenceGroup,
  FIT_LABEL_RECHECK_SECS,
  GROUND_GAP_SECS,
  INTERVAL_BUDGET_SHARE,
  SHEET_LISTING_BUMPS_PER_DAY,
  SHEET_LISTING_BUMPS_PER_SYNC,
  SHEET_LISTING_NOTED_SECS,
  fitReturnReserve,
  gapChecksPerDay,
  solveRecheckDays,
  sweepsCoverGap,
} from "./discovery-cadence";
import { type FirstReadRule, type FirstReadTakeBackReason, firstReadDecision } from "./first-read";
import { reconcileFitLineListings } from "./fit-line-listing";
import { fleetRejectReason, recordFleetRejection } from "./fleet-admission";
import { FLIGHT_ANSWERS_DDL, flightAnswerChanges } from "./flight-answers";
import { FLIGHT_NOTICE_DDL, noteAssignmentWrites } from "./flight-notice";
import { FLOWN_REPORTS_DDL, dropLaunchTestReports } from "./flown-reports";
import type { InstallDayCount } from "./install-days";
import {
  DROP_WAIT_SECS,
  LISTING_WAIT_SECS,
  type ListingHold,
  type MissingRow,
  holdDrops,
  listingSpeaksAloneSql,
  listingsOnFirstDay,
  noteListingsCountedAtStart,
  settleListings,
} from "./listing-rule";
import {
  type OperatorOverride,
  alaskaOperatorFromRegistrant,
  applyExpressOperatorsFromFlights,
  faaRegistrant,
} from "./operator-evidence";
import { readerStatus } from "./reader-hold";
import { countRoster, fleetRoster, programmeRoster, tenantProgrammeRoster } from "./roster";
import { getSheetFitLabels } from "./sheet-fit-labels";
import {
  type TailModNote,
  getSheetModNote,
  getSheetModNotes,
  replaceSheetModNotes,
} from "./sheet-mod-notes";
import {
  type ShopExitColumns,
  modStations,
  noteShopExit,
  shopExitTakenBackOf,
  shopStays,
} from "./shop-exit";
import { readSourceState, unitedRefusesUs } from "./source-health";
import { SPEED_SAMPLES_ADDED_COLUMNS, SPEED_SAMPLES_DDL } from "./speed-samples";
import {
  FIT_LINE_GID,
  UNITED_STARLINK_READ_WHERE,
  equippedSql,
  equippedTier,
  fitLineToDiscoverySql,
  fleetStatusFromWifi,
  heldBackListingSql,
  idleFitLineListingSql,
  isStarlinkProvider,
  lastingEquippedSql,
  likelyTakenBackSql,
  listingHeldSql,
  modHoldSql,
  modNoteStandsSql,
  observedStarlinkSql,
  rowEvidence,
  settledNegativeJoin,
  shopExitColumnsSql,
  shopExitEndSql,
  shopExitEndedSql,
  shopExitFactColumnsSql,
  shopExitLineSql,
  shopExitOnlySql,
  shopExitTimelineColumnsSql,
  shopExitUnreadSinceSql,
} from "./sql/equipped";

import { isRetiredAirportCode, routePlannerPath } from "../utils/airport-renames";
import {
  type AirlineFilter,
  ROUTE_AIRPORT_RE,
  SUPERSEDED_FUTURE_LEG,
  type SqlParam,
  airlineCodes,
  airlineIn,
  cleanAirportPairSql,
  filterKey,
  firstReadStampSql,
  flightNumberGlob,
  isCleanAirportPair,
  placeholders,
  prefixGlob,
  scheduleReadRow,
  sheetSaysStarlink,
  tailAircraftTypeSql,
  tailHash,
  withAirline,
} from "./sql/fragments";
import {
  independentListingSql,
  listedNotCountedSql,
  listedOnSql,
  listedSinceSql,
  regionalFlapSql,
  uncountedReason,
} from "./sql/listed-not-counted";
import { OWN_NUMBERS, heldUnsightedSql } from "./sql/sightings";
import {
  DAY_SEC,
  DEPARTURE_WINDOW_HOURS,
  DEPARTURE_WINDOW_SEC,
  ROUTE_RECENT_SEC,
  TRAILING_WINDOW_DAYS,
  TRAILING_WINDOW_SEC,
  isoDateDaysAgo,
  unixNow,
} from "./sql/windows";
import { type ChartRead, chartFromRows, chartOwnerOf } from "./stored-chart";
import { untilWrite } from "./until-write";

export type { AirlineFilter };
export { DEPARTURE_WINDOW_HOURS, ROUTE_AIRPORT_RE };

type MetaRow = { value: string };

/**
 * How many distinct SQL strings `db.query()` keeps prepared, per handle.
 * bun:sqlite's default is 20 and the cache never evicts: the first 20 strings a
 * process sees stay prepared and every later one is prepared again on each
 * call. The server issues a few hundred distinct strings (189 on a recorded
 * call set across every endpoint family, 632 from src/ over the whole test
 * suite), all built from fixed fragments and IN-lists of bounded length, never
 * from interpolated values. 1000 holds all of them with room, and caps the
 * worst case near 30-40 MB of prepared statements.
 */
export const QUERY_CACHE_SIZE = 1000;

/**
 * Open a connection, no schema work. A process opens one handle and shares
 * it: every open re-prepares statements.
 */
export function openDatabase(path = DB_PATH): Database {
  // A static on the class, read at each query(): set before the first one.
  if (Database.MAX_QUERY_CACHE_SIZE < QUERY_CACHE_SIZE) {
    Database.MAX_QUERY_CACHE_SIZE = QUERY_CACHE_SIZE;
  }
  const db = new Database(path);
  // busy_timeout first: switching to WAL needs a lock, and a boot that overlaps
  // the previous process (deploys) must wait for it rather than crash.
  db.exec("PRAGMA busy_timeout = 5000");
  // WAL so the server's readers never block on a job's write (SQLITE_BUSY).
  db.exec("PRAGMA journal_mode = WAL");
  // Folds each query's duration into whatever span is already open, so page
  // latency can be attributed to SQL. No new spans — see db-timing.ts.
  instrumentDatabase(db);
  return db;
}

/**
 * Keeps the database's -wal and -shm files when the last handle closes. SQLite
 * otherwise deletes them at a clean stop, and the next open makes them again,
 * which takes free disk. A kept -shm file holds the 32 KB that an open needs:
 * SQLite empties it and writes it again at once. For the server's own handle,
 * right after the open. Whoever puts another database file in place takes both
 * side files away with the old one.
 */
export function keepSideFiles(db: Database): void {
  db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1);
}

/**
 * Large sorts stay in memory. SQLite writes them to a temporary file by
 * default, so that an answer that only reads takes free disk too. For the
 * server's own handle, after migrate(): building an index sorts a whole table,
 * and that one belongs in a file.
 */
export function keepSortsInMemory(db: Database): void {
  db.exec("PRAGMA temp_store = MEMORY");
}

/**
 * True when SQLite had no room or no lock for a write: what is stored still
 * reads, and a later write can work. Not for a damaged table, a query that
 * doesn't fit the tables or a database this process may never write
 * (SQLITE_READONLY). A start that meets one of those has to stop, so that a
 * faulty release never passes for a healthy one.
 */
export function isWriteRefused(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code);
  return /^SQLITE_(FULL|BUSY(_\w+)?|IOERR_(WRITE|SHMSIZE))$/.test(code);
}

/**
 * Bring the schema up to date, then refresh planner statistics. Once per
 * process: server boot, or a script's main.
 *
 * Statistics are not optional: without sqlite_stat1 the planner keeps choosing
 * airline= (zero selectivity on a one-airline log) over flight_number IN, and
 * the serving-path indexes sit unused. Measured at production cardinality:
 * 14.6ms → 0.01ms and 103ms → 2.6ms, only after ANALYZE.
 */
export function migrate(db: Database): void {
  setupTables(db);
  // Older statistics still serve; a start must not fail for want of new ones.
  try {
    refreshPlannerStats(db);
  } catch (err) {
    if (!isWriteRefused(err)) throw err;
    logError("Planner statistics not refreshed", err);
  }
}

/**
 * A full ANALYZE reads every index, and holds the write lock while it does: on
 * the live size (some 12M adsb_observations) about 10 s before the server
 * listens, in which the previous deploy's process stands still whenever one of
 * its jobs writes. So it runs only on a database without statistics. A new
 * index costs its own table's ANALYZE; PRAGMA optimize then re-analyzes the
 * tables whose row counts drifted, with a bounded scan.
 */
function refreshPlannerStats(db: Database): void {
  const indexes = db
    .query(
      "SELECT name, tbl_name AS tbl FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as { name: string; tbl: string }[];
  const names = indexes.map((i) => i.name).join(",");
  const key = `${SCHEMA_META_PREFIX}analyzed_indexes`;
  const analyzed = db.query("SELECT value FROM meta WHERE key = ?").get(key) as MetaRow | null;
  if (tableExists(db, "sqlite_stat1") && analyzed) {
    const known = new Set(analyzed.value.split(","));
    const tables = new Set(indexes.filter((i) => !known.has(i.name)).map((i) => i.tbl));
    for (const table of tables) db.exec(`ANALYZE "${table}"`);
    db.exec("PRAGMA analysis_limit = 1000; PRAGMA optimize;");
    if (analyzed.value === names) return;
  } else {
    db.exec("ANALYZE");
  }
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, names);
}

/** openDatabase + migrate, for one-shot CLI entrypoints. */
export function initializeDatabase(): Database {
  const db = openDatabase();
  migrate(db);
  return db;
}

function tableExists(db: Database, tableName: string) {
  return db.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
}

function addColumn(db: Database, table: string, column: string, ddl: string): void {
  if (hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

// One row per newly equipped tail: its first observed revenue departure AFTER
// the install was found. Written by the first-flight watch job; read by
// /feed.xml and /newly-equipped. Kept forever — departure_log's 30-day trim
// would erase the scoop this table exists to preserve.
//
// The key is (tail_number, airline), not the tail alone: registrations move
// between carriers (the AS/HA merger is actively re-registering aircraft), and
// an airline-blind key would silently refuse the second airline's record
// forever — the tenant-default bug class, expressed as a constraint.
const FIRST_FLIGHTS_DDL = `
  CREATE TABLE first_flights (
    tail_number TEXT NOT NULL,
    airline TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    origin TEXT NOT NULL,
    destination TEXT NOT NULL,
    departed_at INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    withdrawn_at INTEGER,
    PRIMARY KEY (tail_number, airline)
  );
  CREATE INDEX IF NOT EXISTS idx_ff_airline ON first_flights(airline, departed_at);
`;

// The scheduled departures of legs updateFlights held back for overlapping
// another of the plane's legs (withoutOverlappingLegs). A held leg never
// reaches upcoming_flights, so departure_log can't see it either, and the
// plane may have flown it: recordFirstFlights abstains for a tail with one
// between its install date and the flight it would name. Trimmed with
// departure_log, whose window covers the watch's 14-day gate.
const OVERLAP_HELD_LEGS_DDL = `
  CREATE TABLE IF NOT EXISTS overlap_held_legs (
    tail_number TEXT NOT NULL,
    airline TEXT NOT NULL,
    departure_time INTEGER NOT NULL,
    held_at INTEGER NOT NULL,
    PRIMARY KEY (tail_number, airline, departure_time)
  );
`;

export type VerificationSource = "united" | "flightradar24" | "spreadsheet" | "alaska" | "qatar";

export interface VerificationLogEntry {
  id?: number;
  tail_number: string;
  source: VerificationSource;
  checked_at: number;
  has_starlink: boolean | null;
  wifi_provider: string | null;
  aircraft_type: string | null;
  flight_number: string | null;
  error: string | null;
  tail_confirmed?: number | null;
  /** The checked leg, "ORIGIN-DEST" (IATA), where the check had one. */
  route?: string | null;
  /** Required: a verification row without an explicit airline would silently
   * be attributed to the wrong carrier (same bug class as the og:image leak). */
  airline: string;
}

// Exported so tests' synthetic in-memory DBs pick up tables added after the
// last `test:setup` snapshot, instead of failing on a stale schema.
export function setupTables(db: Database) {
  // Create starlink_verification_log table
  if (!tableExists(db, "starlink_verification_log")) {
    db.query(`
      CREATE TABLE starlink_verification_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tail_number TEXT NOT NULL,
        source TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        has_starlink INTEGER,
        wifi_provider TEXT,
        aircraft_type TEXT,
        flight_number TEXT,
        error TEXT
      );
    `).run();

    // Create index for fast lookups by tail_number and source
    db.query(`
      CREATE INDEX idx_verification_tail_source
      ON starlink_verification_log(tail_number, source, checked_at DESC);
    `).run();
  }

  {
    const columns = db.query("PRAGMA table_info(starlink_verification_log)").all();
    const hasTailConfirmed = columns.some((col: any) => col.name === "tail_confirmed");
    if (!hasTailConfirmed) {
      db.query("ALTER TABLE starlink_verification_log ADD COLUMN tail_confirmed INTEGER").run();
      info("Database migration: added starlink_verification_log.tail_confirmed");
    }
  }
  // The leg a check asked about ("MLB-IAH"): ferry numbers fly out of several
  // lines, so the number alone can't say which one a jet left.
  addColumn(db, "starlink_verification_log", "route", "TEXT");

  if (!tableExists(db, "starlink_planes")) {
    db.query(
      `
      CREATE TABLE starlink_planes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        aircraft TEXT,
        wifi TEXT,
        sheet_gid TEXT,
        sheet_type TEXT,
        DateFound TEXT,
        TailNumber TEXT,
        OperatedBy TEXT,
        fleet TEXT,
        last_flight_check INTEGER DEFAULT 0,
        last_check_successful INTEGER DEFAULT 0,
        consecutive_failures INTEGER DEFAULT 0
      );`
    ).run();
  }
  // A mainline sheet row's subfleet code ("21C"), for the subfleets an airline
  // announced with Starlink (announced-subfleets.ts).
  addColumn(db, "starlink_planes", "sheet_subfleet", "TEXT");
  // Since when the sheet lists the plane, and what that listing is worth on
  // its own (listing-rule.ts).
  addColumn(db, "starlink_planes", "listed_at", "INTEGER");
  addColumn(db, "starlink_planes", "listing_hold", "TEXT");
  addColumn(db, "starlink_planes", "reads_count_from", "INTEGER");
  addColumn(db, "starlink_planes", "missing_since", "INTEGER");
  addColumn(db, "starlink_planes", "row_missing_since", "INTEGER");

  if (!tableExists(db, "meta")) {
    db.query(
      `
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `
    ).run();
  }

  // Create united_fleet table for fleet-wide discovery
  if (!tableExists(db, "united_fleet")) {
    db.query(`
      CREATE TABLE united_fleet (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tail_number TEXT UNIQUE NOT NULL,
        aircraft_type TEXT,

        -- Source tracking
        first_seen_source TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,

        -- Fleet info
        fleet TEXT DEFAULT 'unknown',
        operated_by TEXT,

        -- Verification state
        starlink_status TEXT DEFAULT 'unknown',
        verified_wifi TEXT,
        verified_at INTEGER,

        -- Discovery scheduling
        discovery_priority REAL DEFAULT 0.5,
        next_check_after INTEGER DEFAULT 0,
        check_attempts INTEGER DEFAULT 0,
        last_check_error TEXT
      );
    `).run();

    info("Created united_fleet table for fleet-wide discovery");
  }

  {
    const columns = db.query("PRAGMA table_info(united_fleet)").all();
    const hasShipNumber = columns.some((col: any) => col.name === "ship_number");
    if (!hasShipNumber) {
      db.query("ALTER TABLE united_fleet ADD COLUMN ship_number TEXT").run();
      db.query("CREATE INDEX IF NOT EXISTS idx_uf_ship ON united_fleet(ship_number)").run();
      info("Database migration: added united_fleet.ship_number");
    }
  }
  addColumn(db, "united_fleet", "rts_until", "INTEGER");
  // Ground-gap returns (discovery-cadence.ts): the last airborne ADS-B
  // sighting, and when a return last pulled this tail's check forward.
  addColumn(db, "united_fleet", "adsb_last_airborne", "INTEGER");
  addColumn(db, "united_fleet", "gap_pulled_at", "INTEGER");
  // A sheet listing of a tail our checks hold as not Starlink (updateDatabase):
  // when it was last noted, and when it last moved the tail's check forward.
  addColumn(db, "united_fleet", "sheet_listed_at", "INTEGER");
  addColumn(db, "united_fleet", "sheet_bumped_at", "INTEGER");
  // The same tail dropped and listed again inside that week: when the listing
  // that stands now was noted. A shop exit ties to either (sql/equipped.ts).
  addColumn(db, "united_fleet", "sheet_relisted_at", "INTEGER");
  // A count made on our first Starlink read of a sheet-listed tail
  // (first-read.ts): the read it stands on while no later read has settled
  // it, and when such a count was last taken back.
  addColumn(db, "united_fleet", "first_read_counted_at", "INTEGER");
  addColumn(db, "united_fleet", "first_read_taken_back_at", "INTEGER");
  addColumn(db, "united_fleet", "first_read_taken_back_reason", "TEXT");
  // The tail's newest ferry out of an installation line, as our own flight
  // data showed it (shop-exit.ts); sql/equipped.ts evidence 7 reads it.
  addColumn(db, "united_fleet", "shop_exit_at", "INTEGER");
  addColumn(db, "united_fleet", "shop_exit_seen_at", "INTEGER");
  addColumn(db, "united_fleet", "shop_exit_station", "TEXT");
  addColumn(db, "united_fleet", "shop_exit_to", "TEXT");
  addColumn(db, "united_fleet", "shop_exit_flight", "TEXT");
  addColumn(db, "united_fleet", "shop_exit_family", "TEXT");
  // A lookup made before the ferry was due no longer listed it (noteShopExit).
  addColumn(db, "united_fleet", "shop_exit_withdrawn_at", "INTEGER");
  // How long that exit's five days have stood still because neither the sheet
  // nor united.com could be read (creditShopExitSilence).
  addColumn(db, "united_fleet", "shop_exit_stood_secs", "INTEGER");
  // When we wrote our own fit-line listing of the tail for its exit
  // (fit-line-listing.ts); cleared when that listing is taken away.
  addColumn(db, "united_fleet", "fit_listed_at", "INTEGER");
  // When the tail's last listing of any source went (noteListingsDropped):
  // a dropped listing keeps a plane off the likely list (likelyTakenBackSql).
  addColumn(db, "united_fleet", "listing_dropped_at", "INTEGER");
  // When the flight updater last asked for this tail's flights, whatever came
  // back: the roster lap (getRosterLapTailDue) spaces its tails by it.
  addColumn(db, "united_fleet", "flights_polled_at", "INTEGER");
  // 1 while a row stands only on our own sightings of the tail flying a United
  // number (sighted-tails.ts) or on the sheet's Future tab (future-tails.ts);
  // the first write from FR24's list or the sheet's Starlink rows clears it.
  addColumn(db, "united_fleet", "sighting_only", "INTEGER");
  // The other two signs that a plane flies for the airline, beside its fleet
  // list's last_seen_at: the newest whole sheet read that had the tail on a
  // working tab, and the newest time we saw it fly for the airline, by a logged
  // departure or on a page of the airline's site (fleet-standing.ts, which moves them across a source's quiet spells). The
  // roster counts on two of the three (roster.ts).
  addColumn(db, "united_fleet", "sheet_tab_at", "INTEGER");
  addColumn(db, "united_fleet", "flown_at", "INTEGER");
  addColumn(db, "united_fleet", "page_at", "INTEGER");

  if (!tableExists(db, "upcoming_flights")) {
    db.query(
      `
      CREATE TABLE upcoming_flights (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tail_number TEXT,
        flight_number TEXT,
        departure_airport TEXT,
        arrival_airport TEXT,
        departure_time INTEGER,
        arrival_time INTEGER,
        last_updated INTEGER,
        FOREIGN KEY (tail_number) REFERENCES starlink_planes(TailNumber)
      );`
    ).run();
  }

  // Rolling 30d log of departed Starlink flights, one row per departure.
  // Populated by updateFlights() archiving rows whose departure_time has
  // passed before the per-tail DELETE. Enables trailing-window queries
  // that upcoming_flights (forward-only ~47h cache) can't answer.
  if (!tableExists(db, "departure_log")) {
    // exec, not query().run(): bun:sqlite's query() prepares only the FIRST
    // statement, so a multi-statement DDL string silently drops every index
    // after the CREATE TABLE. Every block below follows the same rule.
    db.exec(`
      CREATE TABLE departure_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tail_number TEXT NOT NULL,
        airport TEXT NOT NULL,
        departed_at INTEGER NOT NULL
      );
      CREATE INDEX idx_dl_departed ON departure_log(departed_at);
    `);
  }

  if (!tableExists(db, "first_flights")) db.exec(FIRST_FLIGHTS_DDL);
  migrateFirstFlightsKey(db);
  // When takeBackFirstFlights found the claim wrong; NULL while it stands.
  addColumn(db, "first_flights", "withdrawn_at", "INTEGER");
  db.exec(OVERLAP_HELD_LEGS_DDL);

  // Persistent FR24 route lookup cache. Append-only: builds route knowledge over
  // time (which routes a flight number operates, durations) and reduces FR24 calls.
  // Also backfills mainline route data that upcoming_flights can't provide
  // (we only track Starlink planes).
  if (!tableExists(db, "flight_routes")) {
    db.exec(`
      CREATE TABLE flight_routes (
        flight_number TEXT NOT NULL,
        origin TEXT NOT NULL,
        destination TEXT NOT NULL,
        duration_sec INTEGER,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        seen_count INTEGER DEFAULT 1,
        PRIMARY KEY (flight_number, origin, destination)
      );
      CREATE INDEX idx_fr_flight ON flight_routes(flight_number);
      CREATE INDEX idx_fr_route ON flight_routes(origin, destination);
    `);
  }

  // Qatar's flight-status API exposes per-flight equipment but no tail, so the
  // upcoming_flights → starlink_planes JOIN that other carriers use doesn't
  // fit. qatar_schedule caches QR's equipment-code-per-flight directly so the
  // API serves from the DB (per CLAUDE.md "upstream citizenship") instead of
  // proxying live calls.
  if (!tableExists(db, "qatar_schedule")) {
    db.exec(`
      CREATE TABLE qatar_schedule (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        flight_number TEXT NOT NULL,
        scheduled_date TEXT NOT NULL,
        departure_airport TEXT,
        arrival_airport TEXT,
        departure_time INTEGER,
        arrival_time INTEGER,
        equipment_code TEXT,
        wifi_verdict TEXT,
        flight_status TEXT,
        last_updated INTEGER NOT NULL,
        UNIQUE(flight_number, scheduled_date)
      );
      CREATE INDEX idx_qs_dep_time ON qatar_schedule(departure_time);
      CREATE INDEX idx_qs_route ON qatar_schedule(departure_airport, arrival_airport, departure_time);
    `);
  }

  // qatar_schedule keeps one row per (flight, fetch date) and forgets a flight
  // 2h after departure; answering beyond Qatar's ~6-day published window needs
  // what each flight number actually flew, one row per leg per operating day.
  // No wifi column: rows are classified at read time so a phase-table edit
  // reclassifies history too.
  if (!tableExists(db, "qatar_equipment_history")) {
    db.exec(`
      CREATE TABLE qatar_equipment_history (
        flight_number TEXT NOT NULL,
        departure_airport TEXT NOT NULL,
        service_date TEXT NOT NULL,
        arrival_airport TEXT,
        departure_time INTEGER NOT NULL,
        arrival_time INTEGER,
        equipment_code TEXT,
        first_equipment_code TEXT,
        first_seen_at INTEGER NOT NULL,
        -- departure_time - first_seen_at: the swap study buckets by lead time
        first_seen_lead_sec INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        flight_status TEXT,
        -- the by-route query that last returned the row; off-pair through-legs
        -- (ADL-AKL from DOH-AKL) can only be retired through it
        fetch_origin TEXT NOT NULL,
        fetch_destination TEXT NOT NULL,
        fetch_date TEXT NOT NULL,
        stale_at INTEGER,
        PRIMARY KEY (flight_number, departure_airport, service_date)
      )
    `);
  }
  // Which (route, DOH date) queries have succeeded: an in-window "no rows" is
  // only "doesn't operate that day" when the date was actually fetched.
  if (!tableExists(db, "qatar_fetch_coverage")) {
    db.exec(`
      CREATE TABLE qatar_fetch_coverage (
        origin TEXT NOT NULL,
        destination TEXT NOT NULL,
        fetch_date TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (origin, destination, fetch_date)
      )
    `);
  }

  // Per-type Starlink install pipeline from the United Fleet Site progress
  // workbooks (Complete / In Mod / Verification needed), refreshed daily.
  if (!tableExists(db, "fleet_progress")) {
    db.query(`
      CREATE TABLE fleet_progress (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        airline TEXT NOT NULL,
        segment TEXT NOT NULL,
        type_code TEXT NOT NULL,
        total INTEGER,
        starlink_complete INTEGER,
        in_mod INTEGER,
        verification_needed INTEGER,
        sheet_updated TEXT,
        fetched_at INTEGER NOT NULL,
        UNIQUE(airline, segment, type_code)
      );
    `).run();
  }

  // Per-tail pipeline states decoded from the progress workbooks' cell colors
  // (Sheets API grid read). Only count-validated states are ever written.
  if (!tableExists(db, "fleet_progress_tails")) {
    db.query(`
      CREATE TABLE fleet_progress_tails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        airline TEXT NOT NULL,
        segment TEXT NOT NULL,
        type_code TEXT NOT NULL,
        tail TEXT NOT NULL,
        state TEXT NOT NULL,
        mod_location TEXT,
        sheet_updated TEXT,
        fetched_at INTEGER NOT NULL,
        UNIQUE(airline, tail)
      );
    `).run();
  }

  // Every dated chart an airline's own tracker has shown (Alaska's, refreshed
  // monthly). fleet_progress holds only the newest, so a refresh would wipe
  // the reading before it; /timeline reads the dated record from here.
  db.query(`
    CREATE TABLE IF NOT EXISTS fleet_progress_history (
      airline TEXT NOT NULL,
      segment TEXT NOT NULL,
      type_code TEXT NOT NULL,
      chart_date TEXT NOT NULL,
      total INTEGER,
      starlink_complete INTEGER,
      first_stored_at INTEGER NOT NULL,
      PRIMARY KEY (airline, type_code, chart_date)
    );
  `).run();

  // Each airline's headline count through a UTC day, the day's last write
  // kept (database/day-counts.ts). A passed target's day is stated from this
  // row; a count read back from today's list also holds what was listed by
  // then and counted only later.
  db.query(`
    CREATE TABLE IF NOT EXISTS equipped_by_day (
      airline TEXT NOT NULL,
      day TEXT NOT NULL,
      equipped INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (airline, day)
    );
  `).run();

  // The mainline sheet's Starlink hangar notes, strictly parsed
  // (utils/sheet-mod-note.ts); replaced whole on every accepted sheet read.
  db.query(`
    CREATE TABLE IF NOT EXISTS sheet_mod_notes (
      airline TEXT NOT NULL,
      tail_number TEXT NOT NULL,
      station TEXT NOT NULL,
      started TEXT NOT NULL,
      due_back TEXT,
      unsure INTEGER NOT NULL DEFAULT 0,
      holds_until TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      induction INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (airline, tail_number)
    );
  `).run();
  addColumn(db, "sheet_mod_notes", "induction", "INTEGER NOT NULL DEFAULT 0");

  // Observed pipeline transitions (diffed between daily grid reads) — the
  // spine of the movements feed.
  if (!tableExists(db, "pipeline_events")) {
    db.exec(`
      CREATE TABLE pipeline_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        airline TEXT NOT NULL,
        tail TEXT NOT NULL,
        type_code TEXT NOT NULL,
        segment TEXT NOT NULL,
        event TEXT NOT NULL,
        mod_location TEXT,
        observed_at INTEGER NOT NULL
      );
      CREATE INDEX idx_pipeline_events_time ON pipeline_events(airline, observed_at DESC);
    `);
  }

  // When a grid read last had each tail in each state. fleet_progress_tails
  // holds only what the newest read says, so a tail that one read misses would
  // look like an arrival to the next (rememberPipelineStates).
  db.query(`
    CREATE TABLE IF NOT EXISTS pipeline_last_seen (
      airline TEXT NOT NULL,
      tail TEXT NOT NULL,
      state TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (airline, tail, state)
    );
  `).run();

  // Officially-reported fleet/Starlink figures from SEC filings, plus the
  // watcher's record of which filings have already been seen.
  if (!tableExists(db, "fleet_anchors")) {
    db.query(`
      CREATE TABLE fleet_anchors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        airline TEXT NOT NULL,
        as_of_date TEXT NOT NULL,
        scope TEXT NOT NULL,
        metric TEXT NOT NULL,
        value TEXT NOT NULL,
        source_form TEXT NOT NULL,
        source_url TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        UNIQUE(airline, metric, as_of_date)
      );
    `).run();
  }
  if (!tableExists(db, "sec_filings_seen")) {
    db.query(`
      CREATE TABLE sec_filings_seen (
        accession TEXT PRIMARY KEY,
        cik TEXT NOT NULL,
        company TEXT NOT NULL,
        form TEXT NOT NULL,
        filed_date TEXT NOT NULL,
        primary_doc_url TEXT NOT NULL,
        seen_at INTEGER NOT NULL
      );
    `).run();
  }

  // FAA Releasable Aircraft Registry slice for tracked tails (no airline column —
  // the registry is national; tails are globally unique).
  if (!tableExists(db, "faa_registry")) {
    db.query(`
      CREATE TABLE faa_registry (
        tail_number TEXT PRIMARY KEY,
        mode_s_hex TEXT,
        serial TEXT,
        year_mfr TEXT,
        faa_status TEXT NOT NULL,
        registrant TEXT,
        faa_model TEXT,
        expiration_date TEXT,
        dereg_date TEXT,
        last_refreshed INTEGER NOT NULL
      );
    `).run();
  }

  // BTS FGK monthly shadow aggregates (per-operator, per-tail, per-route).
  if (!tableExists(db, "bts_monthly_operators")) {
    db.exec(`
      CREATE TABLE bts_monthly_operators (
        month TEXT NOT NULL,
        op_carrier TEXT NOT NULL,
        flights INTEGER NOT NULL,
        performed INTEGER NOT NULL,
        distinct_tails INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL,
        UNIQUE(month, op_carrier)
      );
      CREATE TABLE bts_monthly_tails (
        month TEXT NOT NULL,
        tail_number TEXT NOT NULL,
        op_carrier TEXT NOT NULL,
        departures INTEGER NOT NULL,
        UNIQUE(month, tail_number)
      );
      CREATE TABLE bts_monthly_routes (
        month TEXT NOT NULL,
        origin TEXT NOT NULL,
        dest TEXT NOT NULL,
        performed INTEGER NOT NULL,
        UNIQUE(month, origin, dest)
      );
      CREATE INDEX idx_bts_tails_month ON bts_monthly_tails(month);
      CREATE INDEX idx_bts_routes_month ON bts_monthly_routes(month);
    `);
  }

  // The same file's operator of each flight number, beside the tables above.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bts_monthly_flights (
      month TEXT NOT NULL,
      flight_number TEXT NOT NULL,
      op_carrier TEXT NOT NULL,
      flights INTEGER NOT NULL,
      UNIQUE(flight_number, month, op_carrier)
    );
    CREATE INDEX IF NOT EXISTS idx_bts_flights_month ON bts_monthly_flights(month);
  `);

  // ADS-B shadow sweep audit trail: one aggregate row per sweep plus the
  // per-aircraft observations it classified against upcoming_flights.
  if (!tableExists(db, "adsb_sweeps")) {
    db.exec(`
      CREATE TABLE adsb_sweeps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        swept_at INTEGER NOT NULL,
        provider TEXT NOT NULL,
        requests INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        tails_queried INTEGER NOT NULL,
        observed INTEGER NOT NULL,
        airborne INTEGER NOT NULL,
        matched INTEGER NOT NULL,
        mismatched INTEGER NOT NULL,
        no_assignment INTEGER NOT NULL,
        no_callsign INTEGER NOT NULL
      );
      CREATE INDEX idx_adsb_sweeps_at ON adsb_sweeps(swept_at);
    `);
  }
  if (!tableExists(db, "adsb_observations")) {
    db.exec(`
      CREATE TABLE adsb_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        observed_at INTEGER NOT NULL,
        tail_number TEXT NOT NULL,
        callsign TEXT,
        hex TEXT,
        airborne INTEGER NOT NULL,
        ground_speed REAL,
        lat REAL,
        lon REAL,
        aircraft_type TEXT,
        provider TEXT NOT NULL,
        shadow_result TEXT,
        assigned_flight TEXT
      );
      CREATE INDEX idx_adsb_obs_tail ON adsb_observations(tail_number, observed_at);
      CREATE INDEX idx_adsb_obs_at ON adsb_observations(observed_at);
    `);
  }
  addColumn(db, "adsb_sweeps", "non_revenue", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "adsb_sweeps", "low_speed", "INTEGER NOT NULL DEFAULT 0");
  // The route-network airport an aircraft was reported on the ground at; what
  // puts a flight draw on its airport pair (adsb-flight-draws.ts).
  addColumn(db, "adsb_observations", "ground_airport", "TEXT");
  ensureAdsbFlightDrawsTable(db);

  // Starlink RFC 8805 geofeed prefixes — backs isStarlinkIp().
  if (!tableExists(db, "starlink_prefixes")) {
    db.exec(`
      CREATE TABLE starlink_prefixes (
        cidr TEXT PRIMARY KEY,
        lo TEXT NOT NULL,
        hi TEXT NOT NULL,
        v6 INTEGER NOT NULL,
        fetched_at INTEGER NOT NULL
      );
    `);
  }

  // Passenger-verify dark-launch probe results. Everything except in_geofeed is
  // client-asserted; trust filtering happens at read time. ip, router_id and
  // ua_hash are no longer written (rows before that change still carry them),
  // and ip_prefix now holds a keyed hash that is blanked after the dedupe
  // window: src/server/passenger-report-fields.ts says what each column holds.
  if (!tableExists(db, "passenger_reports")) {
    db.exec(`
      CREATE TABLE passenger_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reported_at INTEGER NOT NULL,
        ip TEXT NOT NULL,
        ip_prefix TEXT NOT NULL,
        in_geofeed INTEGER NOT NULL,
        source TEXT NOT NULL,
        outcome TEXT NOT NULL,
        claimed_flight TEXT,
        claimed_tail TEXT,
        claimed_date TEXT,
        router_id TEXT,
        ua_hash TEXT,
        airborne_match INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_passenger_reports_prefix ON passenger_reports(ip_prefix, reported_at);
      CREATE INDEX idx_passenger_reports_tail ON passenger_reports(claimed_tail, reported_at);
      CREATE INDEX idx_passenger_reports_at ON passenger_reports(reported_at);
    `);
  }

  // Travellers' "It had Starlink" / "It didn't" on a flown flight's page:
  // src/database/flown-reports.ts says what a row holds, and what it never does.
  db.exec(FLOWN_REPORTS_DDL);

  // Passengers' in-flight speed checks: src/database/speed-samples.ts says
  // what a row holds, and what it never does.
  db.exec(SPEED_SAMPLES_DDL);
  for (const [column, ddl] of SPEED_SAMPLES_ADDED_COLUMNS) {
    addColumn(db, "speed_samples", column, ddl);
  }

  if (tableExists(db, "starlink_planes")) {
    const columns = db.query("PRAGMA table_info(starlink_planes)").all();
    const migrationsRun = [];

    const hasLastFlightCheck = columns.some((col: any) => col.name === "last_flight_check");
    if (!hasLastFlightCheck) {
      db.query("ALTER TABLE starlink_planes ADD COLUMN last_flight_check INTEGER DEFAULT 0").run();
      migrationsRun.push("last_flight_check");

      // Stagger initial check times for planes with existing flight data
      if (tableExists(db, "upcoming_flights")) {
        const now = unixNow();
        const migrationQuery = `
          UPDATE starlink_planes
          SET last_flight_check = ?
          WHERE TailNumber IN (
            SELECT DISTINCT tail_number FROM upcoming_flights
          )
        `;
        const randomHoursAgo = now - Math.floor(Math.random() * 4 + 1) * 60 * 60;
        db.query(migrationQuery).run(randomHoursAgo);
      }
    }

    const hasLastCheckSuccessful = columns.some((col: any) => col.name === "last_check_successful");
    if (!hasLastCheckSuccessful) {
      db.query(
        "ALTER TABLE starlink_planes ADD COLUMN last_check_successful INTEGER DEFAULT 0"
      ).run();
      migrationsRun.push("last_check_successful");

      if (tableExists(db, "upcoming_flights")) {
        db.query(`
          UPDATE starlink_planes
          SET last_check_successful = 1
          WHERE TailNumber IN (
            SELECT DISTINCT tail_number FROM upcoming_flights
          )
        `).run();
      }
    }

    const hasConsecutiveFailures = columns.some((col: any) => col.name === "consecutive_failures");
    if (!hasConsecutiveFailures) {
      db.query(
        "ALTER TABLE starlink_planes ADD COLUMN consecutive_failures INTEGER DEFAULT 0"
      ).run();
      migrationsRun.push("consecutive_failures");
    }

    // Add verified_wifi column - stores what United.com actually reports
    const hasVerifiedWifi = columns.some((col: any) => col.name === "verified_wifi");
    if (!hasVerifiedWifi) {
      db.query("ALTER TABLE starlink_planes ADD COLUMN verified_wifi TEXT DEFAULT NULL").run();
      migrationsRun.push("verified_wifi");
    }

    // Add verified_at timestamp
    const hasVerifiedAt = columns.some((col: any) => col.name === "verified_at");
    if (!hasVerifiedAt) {
      db.query("ALTER TABLE starlink_planes ADD COLUMN verified_at INTEGER DEFAULT NULL").run();
      migrationsRun.push("verified_at");
    }

    // When verified_wifi last turned Starlink; verified_at moves on every re-read.
    const hasSettledAt = columns.some((col: any) => col.name === "starlink_settled_at");
    if (!hasSettledAt) {
      db.query(
        "ALTER TABLE starlink_planes ADD COLUMN starlink_settled_at INTEGER DEFAULT NULL"
      ).run();
      migrationsRun.push("starlink_settled_at");
    }

    if (migrationsRun.length > 0) {
      info(`Database migrations completed: ${migrationsRun.join(", ")}`);
    }
  }

  migrateMultiAirline(db);
  // A listing from before listed_at was kept takes the date the roster noted;
  // one that neither has is left alone (listing-rule.ts).
  runOnce(db, "date_sheet_listings", () => {
    db.query(
      `UPDATE starlink_planes SET listed_at = (
         SELECT COALESCE(uf.sheet_relisted_at, uf.sheet_listed_at) FROM united_fleet uf
         WHERE uf.tail_number = starlink_planes.TailNumber AND uf.airline = starlink_planes.airline)
       WHERE ${SHEET_ROSTER_WHERE} AND listed_at IS NULL`
    ).run("UA");
    noteListingsCountedAtStart(db);
  });
  db.exec(COUNTED_PLANES_DDL);
  ensureIndexes(db);
  dropRedundantIndexes(db);
  runOnce(db, "note_counted_planes", () => noteCountedPlanes(db));
  runOnce(db, "backfill_alaska_regional_operators", () => backfillAlaskaRegionalOperators(db));
  runOnce(db, "clear_alaska_forum_wifi_marks", () => clearAlaskaForumWifiMarks(db));
  runOnce(db, "backfill_flown_types", () => backfillFlownTypes(db));
  runOnce(db, "drop_flown_launch_test_reports", () => {
    const n = dropLaunchTestReports(db);
    if (n > 0) info(`Database migration: ${n} flown-report test rows dropped`);
  });
  db.exec(ASSIGNMENT_LOG_DDL);
  db.exec(CANCELLED_DEPARTURES_DDL);
  db.exec(FLIGHT_ANSWERS_DDL);
  addColumn(db, "flight_page_answers", "thin_since", "INTEGER");
  addColumn(db, "flight_page_answers", "dated_answer", "TEXT");
  db.exec(DAY_AHEAD_ANSWERS_DDL);
  // Browser notices for a watched flight and date (flight-notice.ts).
  db.exec(FLIGHT_NOTICE_DDL);
  // When a lookup last returned the row's departure without its tail
  // (withdrawUnreturnedSightings); cleared when the tail is seen there again.
  addColumn(db, "flight_assignment_log", "withdrawn_at", "INTEGER");
  // Kept when the row moves to the flown record (pruneAssignmentLog).
  addColumn(db, "flown_assignments", "withdrawn_at", "INTEGER");
  // When the row's Starlink flag was read (logFlightAssignments): a flag read
  // after departure says nothing of the plane on the flight's day.
  addColumn(db, "flight_assignment_log", "starlink_read_at", "INTEGER");
  addColumn(db, "flown_assignments", "starlink_read_at", "INTEGER");
  // The stored flag rested on a shop-exit count (logFlightAssignments), which
  // can be taken back after the flight has flown.
  addColumn(db, "flight_assignment_log", "starlink_shop_exit", "INTEGER");
  addColumn(db, "flown_assignments", "starlink_shop_exit", "INTEGER");
  // A lookup of the flight returned the row, not only a poll of a tail we
  // follow (logFlightAssignments): only such rows price a number by type.
  addColumn(db, "flight_assignment_log", "looked_up", "INTEGER");
  addColumn(db, "flown_assignments", "looked_up", "INTEGER");
  // When the departure really left (left-departures.ts).
  addColumn(db, "flight_assignment_log", "departed_at", "INTEGER");
  addColumn(db, "flown_assignments", "departed_at", "INTEGER");
  // When a lookup last returned the row's departure with no unread aircraft
  // on it (noteUnreadAircraft).
  addColumn(db, "unread_aircraft_log", "cleared_at", "INTEGER");
  // The source of the airline-site check that put the row's tail on its
  // departure (site-swap.ts); NULL on a row from a read of the tail's schedule.
  addColumn(db, "upcoming_flights", "placed_by", "TEXT");

  // Per-tail marks from a curated community fleet guide (AF: FlyerTalk). The
  // section only gates the type and names the operator; the guide's seat and
  // cabin detail is never stored beyond it, and never republished.
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_guide_tails (
      airline TEXT NOT NULL,
      tail_number TEXT NOT NULL,
      section TEXT NOT NULL,
      program_type TEXT NOT NULL,
      mark TEXT NOT NULL CHECK (mark IN ('starlink', 'legacy', 'none')),
      guide_updated TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (airline, tail_number)
    )
  `);
}

/**
 * Rebuild first_flights when it still carries the airline-blind
 * `tail_number TEXT PRIMARY KEY`. SQLite can't ALTER a primary key, and the
 * table is append-only and tiny, so a copy is cheaper than living with a
 * constraint that can never record a re-registered tail's second first flight.
 */
function migrateFirstFlightsKey(db: Database): void {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE type='table' AND name='first_flights'")
    .get() as { sql: string } | null;
  if (!row?.sql || /PRIMARY\s+KEY\s*\(\s*tail_number\s*,\s*airline\s*\)/i.test(row.sql)) return;
  db.transaction(() => {
    db.exec(
      FIRST_FLIGHTS_DDL.replace(
        "CREATE TABLE first_flights",
        "CREATE TABLE first_flights_new"
      ).replace("idx_ff_airline ON first_flights", "idx_ff_airline_new ON first_flights_new")
    );
    db.exec(
      `INSERT OR IGNORE INTO first_flights_new
         (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
       SELECT tail_number, airline, flight_number, origin, destination, departed_at, recorded_at
       FROM first_flights`
    );
    db.exec("DROP TABLE first_flights");
    db.exec("ALTER TABLE first_flights_new RENAME TO first_flights");
    db.exec("DROP INDEX IF EXISTS idx_ff_airline_new");
    db.exec("CREATE INDEX IF NOT EXISTS idx_ff_airline ON first_flights(airline, departed_at)");
  })();
  info("Database migration completed: first_flights keyed by (tail_number, airline)");
}

/**
 * Alaska's regional E175s are flown by Horizon (registrations N…QX) and
 * SkyWest (N…SY); each carrier registers in its own suffix block, so the tail
 * names its operator. FR24's as-asa page doesn't, and the type-rule settles
 * passed the airline's own name, so new Horizon deliveries were listed as
 * "Alaska Airlines" (N670QX–N672QX) and the hourly fleet sync copied that
 * label into united_fleet. Null for any other tail: no operator is claimed
 * where the registration can't show it.
 */
const ALASKA_OPERATOR_BY_SUFFIX: ReadonlyArray<{ glob: string; re: RegExp; name: string }> = [
  { glob: "N*SY", re: /^N.*SY$/, name: "SkyWest Airlines" },
  { glob: "N*QX", re: /^N.*QX$/, name: "Horizon Air" },
];

export function alaskaOperatorFromTail(tail: string): string | null {
  return ALASKA_OPERATOR_BY_SUFFIX.find((o) => o.re.test(tail))?.name ?? null;
}

/** The register's registrant first: a Horizon or SkyWest jet outside its
 * carrier's suffix block (N652MK is Horizon's) would otherwise read null and
 * fall back to the airline's own name. Then the suffix block, then null. */
export function alaskaOperator(db: Database, tail: string): string | null {
  return alaskaOperatorFromRegistrant(faaRegistrant(db, tail)) ?? alaskaOperatorFromTail(tail);
}

/** Relabels listed and rostered Alaska tails whose registration block names
 * another operator. Runs once per rule set (migrate); addDiscoveredStarlinkPlane
 * applies the same rule to new listings. */
export function backfillAlaskaRegionalOperators(db: Database): number {
  let changes = 0;
  for (const { glob, name } of ALASKA_OPERATOR_BY_SUFFIX) {
    if (tableExists(db, "starlink_planes")) {
      changes += db
        .query(
          `UPDATE starlink_planes SET OperatedBy = ?1
           WHERE airline = 'AS' AND TailNumber GLOB ?2
             AND (OperatedBy IS NULL OR OperatedBy <> ?1)`
        )
        .run(name, glob).changes;
    }
    if (tableExists(db, "united_fleet")) {
      changes += db
        .query(
          `UPDATE united_fleet SET operated_by = ?1
           WHERE airline = 'AS' AND tail_number GLOB ?2
             AND (operated_by IS NULL OR operated_by <> ?1)`
        )
        .run(name, glob).changes;
    }
  }
  if (changes > 0) info(`Backfilled operator on ${changes} Alaska regional tail rows`);
  return changes;
}

/** Renames rostered tails stored under an airframe their airline no longer
 * flies as built (flownType). Runs once per rule set (migrate);
 * upsertFleetAircraft applies the same rule to every later write. */
export function backfillFlownTypes(db: Database): number {
  const rows = db.query("SELECT tail_number, airline, aircraft_type FROM united_fleet").all() as {
    tail_number: string;
    airline: string;
    aircraft_type: string | null;
  }[];
  const rename = db.query("UPDATE united_fleet SET aircraft_type = ? WHERE tail_number = ?");
  const renamed: string[] = [];
  for (const row of rows) {
    const type = flownType(row.airline, row.aircraft_type);
    if (type === row.aircraft_type) continue;
    rename.run(type, row.tail_number);
    renamed.push(row.tail_number);
  }
  if (renamed.length > 0) info(`Database migration: retyped rebuilt tails ${renamed.join(", ")}`);
  return renamed.length;
}

/**
 * Takes back the verified mark on Alaska tails that only a forum thread named.
 * The import retired in Oct 2026 stamped verified_wifi as if we had read their
 * Wi-Fi, so their flights answered "verified"; no check of ours can read it, so
 * nothing cleared the mark. The listing and the roster's status stay: each tail
 * still counts and still answers yes, as "likely". The roster's copy goes too,
 * since syncSpreadsheetToFleet keeps it over a NULL listing; its verified_at
 * stays, as the Alaska checker's place in the queue. Runs once (migrate), so a
 * mark that a real reading makes later stands. Returns the listings cleared.
 */
export function clearAlaskaForumWifiMarks(db: Database): number {
  if (!tableExists(db, "starlink_planes") || !tableExists(db, "united_fleet")) return 0;
  const forumListed = "airline = 'AS' AND sheet_gid LIKE 'flyertalk\\_%' ESCAPE '\\'";
  const roster = db
    .query(
      `UPDATE united_fleet SET verified_wifi = NULL
       WHERE airline = 'AS' AND verified_wifi = 'Starlink'
         AND tail_number IN (SELECT TailNumber FROM starlink_planes WHERE ${forumListed})`
    )
    .run().changes;
  const listings = db
    .query(
      `UPDATE starlink_planes
       SET verified_wifi = NULL, verified_at = NULL, starlink_settled_at = NULL
       WHERE ${forumListed} AND verified_wifi = 'Starlink'`
    )
    .run().changes;
  if (listings + roster > 0) {
    info(
      `Database migration: cleared the verified Wi-Fi mark on ${listings} forum-listed Alaska tails (${roster} roster rows)`
    );
  }
  return listings;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
    (c) => c.name === column
  );
}

function migrateMultiAirline(db: Database) {
  const tables = [
    "starlink_planes",
    "united_fleet",
    "upcoming_flights",
    "starlink_verification_log",
    "departure_log",
  ];
  const added: string[] = [];
  for (const t of tables) {
    if (!hasColumn(db, t, "airline")) {
      db.query(`ALTER TABLE ${t} ADD COLUMN airline TEXT NOT NULL DEFAULT 'UA'`).run();
      added.push(t);
    }
  }
  if (added.length > 0) info(`Database migration: airline column added to [${added.join(", ")}]`);

  // setMeta namespaces every key it writes, so un-namespaced keys only ever
  // came from before multi-airline.
  runOnce(db, "namespace_meta_keys", () => {
    const renamed = db
      .query("UPDATE meta SET key = 'UA:' || key WHERE key NOT LIKE '%:%'")
      .run().changes;
    if (renamed > 0) info(`Database migration: ${renamed} meta keys namespaced`);
  });
}

/**
 * Schema-work bookkeeping lives under `schema:` keys, which the per-airline
 * `UA:` namespace can never collide with.
 */
const SCHEMA_META_PREFIX = "schema:";

/**
 * Run a one-off data migration once per database, recorded in meta. Takes the
 * write lock up front, which waits its turn: a step that reads before it
 * writes would otherwise fail at once ("database is locked", busy_timeout or
 * not) while the previous deploy's process is mid-write, and the boot with it.
 */
export function runOnce(db: Database, name: string, fn: () => unknown): void {
  const key = `${SCHEMA_META_PREFIX}${name}`;
  if (db.query("SELECT 1 FROM meta WHERE key = ?").get(key)) return;
  db.transaction(() => {
    fn();
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, String(unixNow()));
  }).immediate();
}

function ensureIndexes(db: Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sp_airline   ON starlink_planes(airline);
    CREATE INDEX IF NOT EXISTS idx_uf_airline   ON united_fleet(airline, starlink_status);
    CREATE INDEX IF NOT EXISTS idx_upf_airline  ON upcoming_flights(airline, flight_number);
    CREATE INDEX IF NOT EXISTS idx_vlog_airline ON starlink_verification_log(airline, tail_number);
    CREATE INDEX IF NOT EXISTS idx_vlog_flight  ON starlink_verification_log(flight_number, checked_at DESC);
    CREATE INDEX IF NOT EXISTS idx_upf_tail     ON upcoming_flights(tail_number);
  `);

  // Also declared beside their tables, whose CREATE blocks only run on a new
  // database: an existing one gets them here.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_dl_departed ON departure_log(departed_at);
    CREATE INDEX IF NOT EXISTS idx_ff_airline  ON first_flights(airline, departed_at);
    CREATE INDEX IF NOT EXISTS idx_fr_flight   ON flight_routes(flight_number);
    CREATE INDEX IF NOT EXISTS idx_fr_route    ON flight_routes(origin, destination);
    CREATE INDEX IF NOT EXISTS idx_qs_dep_time ON qatar_schedule(departure_time);
    CREATE INDEX IF NOT EXISTS idx_qs_route    ON qatar_schedule(departure_airport, arrival_airport, departure_time);
    CREATE INDEX IF NOT EXISTS idx_pipeline_events_time ON pipeline_events(airline, observed_at DESC);
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_qeh_fn_date ON qatar_equipment_history(flight_number, service_date);
    CREATE INDEX IF NOT EXISTS idx_qeh_fn_dep  ON qatar_equipment_history(flight_number, departure_time);
    CREATE INDEX IF NOT EXISTS idx_qeh_fetch   ON qatar_equipment_history(fetch_origin, fetch_destination, fetch_date);
  `);

  // Lookups that had no index to use:
  //  - idx_sp_tail: every equipped test correlates starlink_planes on
  //    TailNumber; without it each roster row scanned the table (hub card
  //    64ms → 4ms, subfleet rates 64ms → 2ms on the 2026-09-21 snapshot).
  //  - idx_dl_tail: archivePastDepartures' dedupe and the first-flight veto
  //    probe departure_log by (tail, time).
  //  - idx_upf_flight: check-flight filters upcoming_flights by flight number
  //    and a time window; idx_upf_route: route pages by airline and pair.
  //  - idx_vlog_airline_time: type pages and freshness read one airline's log
  //    by checked_at.
  //  - idx_qfc_date: the coverage lookup filters on fetch_date alone, which
  //    the (origin, destination, fetch_date) key can't seek.
  //  - idx_bts_routes_pair: isScheduledLeg asks "any month on this pair?",
  //    which UNIQUE(month, origin, dest) can only skip-scan.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sp_tail  ON starlink_planes(TailNumber);
    CREATE INDEX IF NOT EXISTS idx_dl_tail  ON departure_log(tail_number, departed_at);
    CREATE INDEX IF NOT EXISTS idx_upf_flight ON upcoming_flights(flight_number, departure_time);
    CREATE INDEX IF NOT EXISTS idx_upf_route  ON upcoming_flights(airline, departure_airport, arrival_airport);
    CREATE INDEX IF NOT EXISTS idx_vlog_airline_time ON starlink_verification_log(airline, checked_at);
    CREATE INDEX IF NOT EXISTS idx_qfc_date ON qatar_fetch_coverage(fetch_date);
    CREATE INDEX IF NOT EXISTS idx_bts_routes_pair ON bts_monthly_routes(origin, dest);
  `);
  // idx_vlog_flight and idx_upf_tail exist for the serving path:
  // getFlightHistorySummary runs three flight_number-filtered queries per
  // permalink render and had only airline-leading indexes to use — on a
  // one-airline 76k-row log that is a full-table range scan, measured at ~150ms
  // of the permalink's 152ms. They only get used after ANALYZE (see migrate).
}

/**
 * Redundant, so pure write cost: idx_fleet_tail and idx_qs_flight duplicate
 * UNIQUE constraints' own indexes; departure_log.airport is never filtered
 * on; getNextPlanesToVerify filters airline + next_check_after, which
 * idx_fleet_discovery (starlink_status first) can't serve.
 */
function dropRedundantIndexes(db: Database): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_fleet_tail;
    DROP INDEX IF EXISTS idx_qs_flight;
    DROP INDEX IF EXISTS idx_dl_airport;
    DROP INDEX IF EXISTS idx_fleet_discovery;
  `);
}

/**
 * Refusal reason for a destructive roster replace, or null when sane.
 * A 200-with-HTML body parses to 0 rows; replacing the roster with it would
 * irreversibly reset DateFound/verified state on the next good run. The sheet
 * roster has no fixed healthy size, so the rule is relative shrink plus a
 * non-empty floor (fleet-sync's minFleetSanity covers the FR24 path).
 */
function rosterReplaceRefusal(newCount: number, existingCount: number): string | null {
  if (newCount === 0) {
    return "parsed 0 rows";
  }
  if (existingCount > 20 && newCount < existingCount / 2) {
    return `parsed ${newCount} rows < 50% of existing ${existingCount}`;
  }
  return null;
}

/** Sheet-roster rows for one airline (our own rows excluded: discovery's and
 * our fit-line listings). Shared by the floor COUNT and the destructive DELETE
 * so they can never drift apart. */
export const SHEET_ROSTER_WHERE = `sheet_gid NOT IN ('discovery', '${FIT_LINE_GID}') AND airline = ?`;

/** Our own listings, which the sheet's read keeps and, once the sheet lists
 * the tail, makes the sheet's. */
const OWN_LISTING_GIDS = `('discovery', '${FIT_LINE_GID}')`;

/** The tails United's community sheet lists, as the last accepted scrape
 * stored them, and when that scrape landed. Read from the table rather than
 * held in memory: jobs skip a boot run that isn't due, so a process can serve
 * for an hour before its first scrape, and a memory-only list made every
 * verified tail look missing from the sheet in that hour. */
export function getSheetListedTails(db: Database): {
  tails: Set<string>;
  updatedAt: number | null;
} {
  const rows = db
    .query(`SELECT TailNumber FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE}`)
    .all("UA") as { TailNumber: string }[];
  return {
    tails: new Set(rows.map((r) => r.TailNumber)),
    updatedAt: readSourceState(db, "sheet_scrape", "UA")?.lastSuccessAt ?? null,
  };
}

/** Tabs a read could not read (fetchAllSheets' `held`), whose stored rows
 * stand as they are instead of being replaced. A tab is its gid and its
 * workbook (`fleet`): the two workbooks reuse small gids. */
export interface SheetHold {
  tabs: ReadonlyArray<{ gid: string; fleet: string }>;
  /** Every tail the read saw on a tab it did read, Starlink or not. Without a
   * SheetHold, updateDatabase takes a tail that isn't listed as taken back. */
  readTails: ReadonlySet<string>;
}

/** Meta key of the tabs the last accepted read held, as a JSON array of
 * sheetTabKey(fleet, gid). Their rows say what the sheet said when each tab
 * was last read, which may be weeks back, so they are not a current listing
 * (sheetRowCurrent). A refused read writes nothing and leaves it as it was. */
const SHEET_HELD_TABS_META = "sheetHeldTabs";

/** The tabs the airline's last accepted sheet read held. */
function sheetHeldTabs(db: Database, airline: string): ReadonlySet<string> {
  const raw = getMeta(db, SHEET_HELD_TABS_META, airline);
  if (!raw) return new Set();
  try {
    const keys: unknown = JSON.parse(raw);
    return new Set(Array.isArray(keys) ? keys.map(String) : []);
  } catch {
    return new Set();
  }
}

/** Meta key: when the sheet's drops of the last 30 days, or of those before the
 * oldest one still held, were let through, as a JSON array of unix seconds
 * (holdDrops). */
const SHEET_DROPS_META = "sheetDrops";

/** `oldestHeld`: a held drop is weighed with the drops of its own day, so those
 * are kept for as long as it waits. */
function acceptedDrops(
  db: Database,
  airline: string,
  now: number,
  oldestHeld: number | null
): number[] {
  const from = Math.min(now, oldestHeld ?? now) - TRAILING_WINDOW_SEC;
  try {
    const times: unknown = JSON.parse(getMeta(db, SHEET_DROPS_META, airline) ?? "[]");
    return Array.isArray(times) ? times.map(Number).filter((t) => t > from && t <= now) : [];
  } catch {
    return [];
  }
}

/**
 * Decide on the planes the sheet's read lists no more, before their rows go
 * (listing-rule.ts):
 *  - too many planes that count, gone at once, stay as they are, marked
 *    `missing_since`, until a person has looked;
 *  - one with no row in this read stays as it is, counted or not, marked
 *    `row_missing_since`, until DROP_WAIT_SECS are over. A row that is there
 *    without Starlink is the sheet's word, and so is a listing withdrawn on
 *    its first day: those don't wait;
 *  - one that doesn't count moves no count: it uses up none of that limit and
 *    goes, so a slip that is taken back leaves nothing behind. Only while many
 *    wait does it stay too where our reads speak against the listing, since
 *    back on the sheet it would be a new listing that they no longer speak to;
 *  - one whose last answers from united.com were Starlink stays on those, as a
 *    find of our own: the sheet's cell never was all that counted it;
 *  - any other goes with its row.
 * Returns the tails that stay the sheet's.
 */
function settleDrops(
  db: Database,
  airline: string,
  listedNow: readonly Partial<Aircraft>[],
  now: number,
  hold: { isHeld: string; heldParams: string[]; readTails?: ReadonlySet<string> }
): Set<string> {
  const listed = new Set(listedNow.map((a) => a.TailNumber ?? ""));
  const held = hold.isHeld ? `(${hold.isHeld})` : "0";
  const rows = (
    db
      .query(
        `SELECT TailNumber AS tail, missing_since, row_missing_since, ${held} AS held_tab,
                ${equippedSql("starlink_planes")} AS counts,
                COALESCE(listed_at, 0) <= ? AS stood,
                COALESCE(listing_hold, 'other_reading') = 'other_reading' AS read_against,
                (verified_wifi IS 'Starlink' OR (
                  SELECT COUNT(*) = 2 AND MIN(has_starlink) = 1 FROM (
                    SELECT has_starlink FROM starlink_verification_log
                    WHERE tail_number = TailNumber AND airline = starlink_planes.airline
                      AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
                    ORDER BY checked_at DESC LIMIT 2))) AS read_starlink
         FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE}`
      )
      .all(...hold.heldParams, now - LISTING_WAIT_SECS, airline) as Array<
      MissingRow & {
        row_missing_since: number | null;
        held_tab: number;
        counts: number;
        stood: number;
        read_against: number;
        read_starlink: number;
      }
    >
  ).filter((r) => !listed.has(r.tail));
  const isRead = (r: { tail: string; held_tab: number }) =>
    r.held_tab !== 1 || !!hold.readTails?.has(r.tail);
  const missing = rows.filter(isRead);
  const weighs = (r: { counts: number; missing_since: number | null }) =>
    r.counts === 1 || r.missing_since !== null;
  // Held before, and on a tab this read couldn't read: still held, and still
  // part of the change a person has to look at.
  const waiting = rows.filter((r) => !isRead(r) && r.missing_since !== null);
  const missedAt = (r: (typeof rows)[number]) => r.missing_since ?? r.row_missing_since ?? now;
  const since = [...missing, ...waiting].map(missedAt);
  const accepted = acceptedDrops(db, airline, now, since.length ? Math.min(...since) : null);
  const tooMany = holdDrops(
    missing.filter(weighs).map((m) => ({ tail: m.tail, missing_since: missedAt(m) })),
    [...accepted, ...waiting.flatMap((r) => r.missing_since ?? [])],
    now
  );
  if (tooMany.size > 0) {
    for (const m of missing) if (m.counts !== 1 && m.read_against === 1) tooMany.add(m.tail);
  }
  const rowGone = missing.filter(
    (m) => hold.readTails?.has(m.tail) === false && (m.counts === 1 || m.stood === 1)
  );
  const waits = new Set(
    rowGone.filter((m) => now < missedAt(m) + DROP_WAIT_SECS).map((m) => m.tail)
  );
  const stays = new Set([...tooMany, ...waits]);
  const list = (tails: Iterable<string>) => JSON.stringify([...tails]);
  // A plane the sheet lists again is missing no more.
  db.query(
    `UPDATE starlink_planes SET missing_since = NULL, row_missing_since = NULL
     WHERE ${SHEET_ROSTER_WHERE} AND TailNumber NOT IN (SELECT value FROM json_each(?))`
  ).run(airline, list(rows.filter((r) => !isRead(r)).map((r) => r.tail)));
  const mark = db.query(
    `UPDATE starlink_planes SET missing_since = ?, row_missing_since = ?
     WHERE ${SHEET_ROSTER_WHERE} AND TailNumber = ?`
  );
  for (const m of missing) {
    if (!stays.has(m.tail)) continue;
    const at = missedAt(m);
    mark.run(tooMany.has(m.tail) ? at : null, waits.has(m.tail) ? at : null, airline, m.tail);
  }
  const newlyMissed = rowGone.filter((m) => waits.has(m.tail) && missedAt(m) === now);
  if (newlyMissed.length > 0) {
    info("Sheet read has no row for these tails; their listings stand for a day", {
      airline,
      tails: newlyMissed.map((m) => m.tail),
    });
  }
  const goes = missing.filter((m) => !stays.has(m.tail));
  const ours = goes.filter((m) => m.read_starlink === 1).map((m) => m.tail);
  db.query(
    `UPDATE starlink_planes SET sheet_gid = 'discovery', sheet_type = 'discovery',
            listed_at = NULL, listing_hold = NULL, reads_count_from = NULL
     WHERE ${SHEET_ROSTER_WHERE} AND TailNumber IN (SELECT value FROM json_each(?))`
  ).run(airline, list(ours));
  if (ours.length > 0) {
    info("Sheet dropped these tails; united.com last showed Starlink on them, so they stay", {
      airline,
      tails: ours,
    });
  }
  setMeta(
    db,
    SHEET_DROPS_META,
    JSON.stringify([...accepted, ...goes.filter(weighs).map(missedAt)]),
    airline
  );
  return stays;
}

/**
 * The sheet dropped a listing that had set our earlier reads aside
 * (listing-rule.ts): the roster takes back what those reads say, so the plane
 * answers as it did before it was listed. A first-read count's tail is left to
 * closeDelistedFirstReads.
 */
function restoreSettles(
  db: Database,
  airline: string,
  tails: readonly string[],
  now: number
): void {
  const open = db.query(
    `SELECT starlink_status, fleet, airline FROM united_fleet uf
     WHERE uf.tail_number = ? AND uf.airline = ? AND uf.starlink_status = 'unknown'
       AND uf.first_read_counted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM starlink_planes sp
                       WHERE sp.TailNumber = uf.tail_number AND sp.airline = uf.airline)`
  );
  const settle = db.query(
    `UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = ?, verified_at = ?
     WHERE tail_number = ? AND airline = ?`
  );
  const lastRead = db.query(
    `SELECT MAX(checked_at) AS at FROM starlink_verification_log
     WHERE tail_number = ? AND airline = ? AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}`
  );
  for (const tail of tails) {
    const prev = open.get(tail, airline) as Parameters<typeof emitFleetStatusChange>[0] | null;
    if (!prev) continue;
    const { verdict } = computeWifiConsensus(db, tail, {
      sources: OBSERVED_WIFI_SOURCES,
      airline,
      now,
    });
    if (verdict === null || verdict === "Starlink") continue;
    const { at } = lastRead.get(tail, airline) as { at: number | null };
    settle.run(verdict, at, tail, airline);
    emitFleetStatusChange(prev, "negative");
  }
}

/** The sheet's changes waiting for a person (SHEET_DAILY_LIMIT), by direction. */
export function heldSheetChanges(
  db: Database,
  airline: string
): { added: string[]; dropped: string[] } {
  const tails = (where: string) =>
    (
      db
        .query(
          `SELECT TailNumber AS t FROM starlink_planes WHERE airline = ? AND ${where} ORDER BY t`
        )
        .all(airline) as { t: string }[]
    ).map((r) => r.t);
  return {
    added: tails("listing_hold = 'many_at_once'"),
    dropped: tails("missing_since IS NOT NULL"),
  };
}

/** Returns the refusal reason when the parsed roster fails the sanity floor
 * (nothing written), or null when the replace proceeded. */
export function updateDatabase(
  db: Database,
  totalAircraftCount: number,
  starlinkAircraft: Partial<Aircraft>[],
  fleetStats: FleetStats,
  airline: string,
  /** This read's hangar notes; omitted, the stored ones are left as they are. */
  modNotes?: TailModNote[],
  /** Filled with the tails whose sheet row read Starlink at the last accepted
   * read and does not now. */
  takenBack: string[] = [],
  hold?: SheetHold
): string | null {
  // A held tab's rows are neither replaced nor counted in the floor: the floor
  // weighs this read against the rows it replaces, so a held tab can't lift a
  // read whose other tabs came back mostly empty past it.
  const heldTabs = hold?.tabs ?? [];
  // Rows are written with fleet `?? "express"`; an older NULL reads the same.
  const isHeld = heldTabs
    .map(() => "(sheet_gid = ? AND COALESCE(fleet, 'express') = ?)")
    .join(" OR ");
  const heldParams = heldTabs.flatMap((t) => [t.gid, t.fleet]);
  const notHeld = heldTabs.length > 0 ? ` AND NOT (${isHeld})` : "";
  const existingSheetRows = (
    db
      .query(`SELECT COUNT(*) AS n FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE}${notHeld}`)
      .get(airline, ...heldParams) as { n: number }
  ).n;
  const refusal = rosterReplaceRefusal(starlinkAircraft.length, existingSheetRows);
  if (refusal) {
    logError(
      `updateDatabase(${airline}): refusing roster replace — ${refusal}; keeping existing data`
    );
    return refusal;
  }

  const listedBefore = new Set<string>();
  const sheetListedBefore = new Set<string>();
  // Our own fit-line listings: the sheet listing such a tail is its own news.
  const fitLineBefore = new Set<string>();
  const newlyListed: Array<{ tail: string; fleet: string }> = [];
  let operatorOverrides: OperatorOverride[] = [];
  const now = unixNow();
  db.transaction(() => {
    // Get existing data before clearing the table
    const existingDates = new Map<string, string>();
    const existingAircraft = new Map<string, string>();
    const existingOperators = new Map<string, string>();
    const existingFlightChecks = new Map<
      string,
      { last_flight_check: number; last_check_successful: number; consecutive_failures: number }
    >();
    const existingVerification = new Map<
      string,
      {
        verified_wifi: string | null;
        verified_at: number | null;
        starlink_settled_at: number | null;
        listed_at: number | null;
        listing_hold: string | null;
        reads_count_from: number | null;
      }
    >();

    const existingPlanes = db
      .query(
        "SELECT TailNumber, sheet_gid, DateFound, aircraft, OperatedBy, last_flight_check, last_check_successful, consecutive_failures, verified_wifi, verified_at, starlink_settled_at, listed_at, listing_hold, reads_count_from FROM starlink_planes WHERE airline = ?"
      )
      .all(airline) as {
      TailNumber: string;
      sheet_gid: string | null;
      DateFound: string;
      aircraft: string | null;
      OperatedBy: string | null;
      last_flight_check: number;
      last_check_successful: number;
      consecutive_failures: number;
      verified_wifi: string | null;
      verified_at: number | null;
      starlink_settled_at: number | null;
      listed_at: number | null;
      listing_hold: string | null;
      reads_count_from: number | null;
    }[];

    for (const plane of existingPlanes) {
      if (plane.TailNumber) {
        listedBefore.add(plane.TailNumber);
        if (plane.sheet_gid !== "discovery" && plane.sheet_gid !== FIT_LINE_GID) {
          sheetListedBefore.add(plane.TailNumber);
        }
        if (plane.sheet_gid === FIT_LINE_GID) fitLineBefore.add(plane.TailNumber);
        if (plane.DateFound) {
          existingDates.set(plane.TailNumber, plane.DateFound);
        }
        // Fallbacks for a blank or unplain sheet cell, so only in a plain
        // shape: a value stored before the read checked cells is not kept.
        for (const [field, value, plain, into] of [
          ["aircraft", plane.aircraft, plainTypeName, existingAircraft],
          ["operated_by", plane.OperatedBy, plainOperatorName, existingOperators],
        ] as const) {
          if (!value) continue;
          if (plain(value)) into.set(plane.TailNumber, value);
          else
            reportOddSheetCell(field, value, {
              tail: plane.TailNumber,
              gid: plane.sheet_gid ?? "",
              outcome: "the value stored before is not used",
            });
        }
        // Preserve flight check data to avoid resetting on every scraper run
        existingFlightChecks.set(plane.TailNumber, {
          last_flight_check: plane.last_flight_check || 0,
          last_check_successful: plane.last_check_successful || 0,
          consecutive_failures: plane.consecutive_failures || 0,
        });
        // Preserve verification data
        existingVerification.set(plane.TailNumber, {
          verified_wifi: plane.verified_wifi,
          verified_at: plane.verified_at,
          starlink_settled_at: plane.starlink_settled_at,
          listed_at: plane.listed_at,
          listing_hold: plane.listing_hold,
          reads_count_from: plane.reads_count_from,
        });
      }
    }

    // Secondary source for aircraft type when sheet cell is blank: united_fleet
    // is populated by FR24 fleet sync (f.aircraft.model.text).
    const fleetAircraftTypes = new Map<string, string>();
    for (const row of db
      .query(
        "SELECT tail_number, aircraft_type FROM united_fleet WHERE aircraft_type IS NOT NULL AND aircraft_type <> '' AND airline = ?"
      )
      .all(airline) as Array<{ tail_number: string; aircraft_type: string }>) {
      fleetAircraftTypes.set(row.tail_number, row.aircraft_type);
    }

    // Before anything goes: the planes this read lists no more.
    const stays = settleDrops(db, airline, starlinkAircraft, now, {
      isHeld,
      heldParams,
      readTails: hold?.readTails,
    });

    const heldTails = new Set(
      heldTabs.length > 0
        ? (
            db
              .query(
                `SELECT TailNumber FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE} AND (${isHeld})`
              )
              .all(airline, ...heldParams) as { TailNumber: string }[]
          ).map((r) => r.TailNumber)
        : []
    );
    // The tail now on a tab this read did read: that row speaks for it.
    const dropHeldRow =
      heldTails.size > 0
        ? db.query(
            `DELETE FROM starlink_planes WHERE TailNumber = ? AND ${SHEET_ROSTER_WHERE} AND (${isHeld})`
          )
        : null;

    if (modNotes) {
      replaceSheetModNotes(
        db,
        airline,
        modNotes,
        undefined,
        heldTabs.length > 0 ? hold?.readTails : undefined,
        new Set(starlinkAircraft.map((a) => (a.TailNumber ?? "").trim().toUpperCase())),
        new Set([...stays].filter((t) => hold?.readTails.has(t) === false))
      );
    }

    // Update meta data
    // Only delete spreadsheet planes, preserve discovered ones (sheet_gid = 'discovery')
    db.query(
      `DELETE FROM starlink_planes WHERE ${SHEET_ROSTER_WHERE}${notHeld}
         AND missing_since IS NULL AND row_missing_since IS NULL`
    ).run(airline, ...heldParams);
    stampLastUpdated(db, airline, "sheet-scrape");
    setMeta(
      db,
      SHEET_HELD_TABS_META,
      JSON.stringify(heldTabs.map((t) => sheetTabKey(t.fleet, t.gid))),
      airline
    );

    // Raw sheet tallies. These are a FALLBACK floor, not the published number:
    // refreshFleetMeta() below overwrites every total with roster-derived
    // counts whenever united_fleet has rows for this airline. The sheet's own
    // row sums are wrong as a denominator — its express tabs carry SkyWest's
    // entire operation (their Delta/American/Alaska flying included), which
    // inflated the published UA fleet to 1,818 against a real roster of ~1,641
    // and United's own pipeline sheet's 1,623, understating coverage by ~3.5
    // points (and express by ~18). A read that held a tab summed only part of
    // the sheet, so the last whole read's floor stands.
    if (heldTabs.length === 0) setMeta(db, "totalAircraftCount", totalAircraftCount, airline);
    for (const [fleetType, stats] of heldTabs.length > 0 ? [] : Object.entries(fleetStats)) {
      for (const [metric, value] of Object.entries(stats)) {
        const key = `${fleetType}${metric.charAt(0).toUpperCase() + metric.slice(1)}`;
        setMeta(
          db,
          key,
          metric === "percentage" ? (value as number).toFixed(2) : String(value),
          airline
        );
      }
    }

    // Get our own rows (discovery's, our fit-line listings) so we don't duplicate them
    const discoveredTails = new Set(
      (
        db
          .query(
            `SELECT TailNumber FROM starlink_planes WHERE sheet_gid IN ${OWN_LISTING_GIDS} AND airline = ?`
          )
          .all(airline) as {
          TailNumber: string;
        }[]
      ).map((r) => r.TailNumber)
    );

    // Insert aircraft data
    const insertStmt = db.query(`
      INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, last_flight_check, last_check_successful, consecutive_failures, verified_wifi, verified_at, starlink_settled_at, airline, sheet_subfleet, listed_at, listing_hold, reads_count_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Sheet now lists a plane that discovery, or our fit-line listing, found
    // first: promote the row with sheet metadata but keep
    // DateFound/verified_wifi/last_flight_check intact.
    const updateDiscoveredStmt = db.query(`
      UPDATE starlink_planes
      SET aircraft = ?, OperatedBy = ?, fleet = ?, sheet_gid = ?, sheet_type = ?, wifi = ?,
          sheet_subfleet = ?, listed_at = ?
      WHERE TailNumber = ? AND sheet_gid IN ${OWN_LISTING_GIDS} AND airline = ?
    `);

    // The sheet can carry one tail on two rows (N89349 sat on two E175 rows,
    // typed "ERJ-175" and "E175SC"). One listing per tail, first row wins:
    // a second row made every count over starlink_planes one higher than the
    // roster's count of the same aircraft.
    const written = new Set<string>();

    for (const aircraft of starlinkAircraft) {
      const tailNumber = aircraft.TailNumber || "";
      if (!looksLikeValidTailNumber(tailNumber)) {
        reportOddSheetCell("tail", tailNumber, {
          tail: tailNumber,
          gid: aircraft.sheet_gid ?? "",
          outcome: "its row is skipped",
        });
        continue;
      }
      if (written.has(tailNumber)) {
        warn(`skipping second sheet row for tail '${tailNumber}' (sheet ${aircraft.sheet_gid})`);
        continue;
      }
      written.add(tailNumber);
      if (heldTails.delete(tailNumber)) dropHeldRow?.run(tailNumber, airline, ...heldParams);

      // Sheet value wins if present; otherwise united_fleet's name (FR24-sourced)
      // where it names the type we had; otherwise what we had; last, the type
      // the row's mainline tab names. Prevents blank sheet cells from wiping a
      // known type every hour, and a plane FR24 doesn't know yet from listing
      // with none. A name we had from another source may say only "A321neo" of a
      // jet FR24 names as an A321XLR, so it holds only against another type.
      const tabType = aircraft.tab_aircraft ?? "";
      const stored = existingAircraft.get(tailNumber);
      const fleetType = fleetAircraftTypes.get(tailNumber);
      const aircraftType =
        aircraft.Aircraft ||
        (fleetType && (stored === tabType || sameAircraftFamily(stored, fleetType)) && fleetType) ||
        stored ||
        fleetType ||
        tabType;

      const operatedBy =
        aircraft.OperatedBy ||
        existingOperators.get(tailNumber) ||
        AIRLINES[airline]?.name ||
        airline;

      if (discoveredTails.has(tailNumber)) {
        updateDiscoveredStmt.run(
          aircraftType,
          operatedBy,
          aircraft.fleet ?? "express",
          aircraft.sheet_gid ?? "",
          aircraft.sheet_type ?? "",
          aircraft.WiFi ?? "",
          aircraft.sheet_subfleet || null,
          now,
          tailNumber,
          airline
        );
        // Our fit-line listing stood on the sheet's note alone: the sheet's
        // listing is noted as any new listing is, so the exit ties to it.
        if (fitLineBefore.has(tailNumber)) {
          newlyListed.push({ tail: tailNumber, fleet: aircraft.fleet ?? "express" });
        }
        continue;
      }

      // Preserve existing DateFound or use new one, fallback to today only for truly new aircraft
      const dateFound =
        aircraft.DateFound ||
        existingDates.get(tailNumber) ||
        new Date().toISOString().split("T")[0];

      // Preserve flight check data for existing planes, use 0 for new planes
      const flightCheckData = existingFlightChecks.get(tailNumber) || {
        last_flight_check: 0,
        last_check_successful: 0,
        consecutive_failures: 0,
      };

      // Preserve verification data
      const verificationData = existingVerification.get(tailNumber) || {
        verified_wifi: null,
        verified_at: null,
        starlink_settled_at: null,
        // The first read of all finds listings of any age: it dates none.
        listed_at: existingSheetRows > 0 ? now : null,
        listing_hold: null,
        reads_count_from: null,
      };

      if (!listedBefore.has(tailNumber)) {
        newlyListed.push({ tail: tailNumber, fleet: aircraft.fleet ?? "express" });
      }

      insertStmt.run(
        aircraftType,
        aircraft.WiFi ?? "",
        aircraft.sheet_gid ?? "",
        aircraft.sheet_type ?? "",
        dateFound,
        tailNumber,
        operatedBy,
        aircraft.fleet ?? "express",
        flightCheckData.last_flight_check,
        flightCheckData.last_check_successful,
        flightCheckData.consecutive_failures,
        verificationData.verified_wifi,
        verificationData.verified_at,
        verificationData.starlink_settled_at,
        airline,
        aircraft.sheet_subfleet || null,
        verificationData.listed_at,
        verificationData.listing_hold,
        verificationData.reads_count_from
      );
    }

    // A held row is no take-back: nobody has read its tab. Unless the read
    // met the tail on a tab it did read, without Starlink: that row speaks.
    for (const tail of heldTails) {
      if (!hold?.readTails.has(tail) || stays.has(tail)) continue;
      heldTails.delete(tail);
      dropHeldRow?.run(tail, airline, ...heldParams);
    }
    for (const tail of sheetListedBefore) {
      if (written.has(tail) || heldTails.has(tail) || stays.has(tail)) continue;
      takenBack.push(tail);
    }

    // Purge discovery false-positives that have since verified as not-Starlink
    db.query(
      "DELETE FROM starlink_planes WHERE sheet_gid = 'discovery' AND verified_wifi IS NOT NULL AND verified_wifi != 'Starlink' AND airline = ?"
    ).run(airline);
    noteListingsDropped(db, airline, listedBefore);
    restoreSettles(db, airline, takenBack, now);
    if (airline === "UA") {
      settleListings(db, now, undefined, new Set(starlinkAircraft.map((a) => a.TailNumber ?? "")));
      settleCountedDates(db, now);
    }

    if (airline === "UA") operatorOverrides = applyExpressOperatorsFromFlights(db);
  }).immediate();

  // The only trace of a take-back: the row is simply gone from the next read.
  if (takenBack.length > 0) {
    info("Sheet no longer lists these tails with Starlink", { airline, tails: takenBack });
  }

  for (const o of operatorOverrides) {
    info(`Operator from flights: ${o.tail} sheet says "${o.from}", its legs say "${o.to}"`);
    metrics.increment(COUNTERS.OPERATOR_FROM_FLIGHTS, {
      airline: normalizeAirlineTag(airline),
      fleet: normalizeFleet("express"),
    });
  }

  // Overwrite the raw sheet tallies with roster-derived totals. united_fleet
  // (FR24-sourced) agrees with United's own pipeline sheet to within ~1%; the
  // community sheet's row sums do not (see the comment on the fallback writes
  // above). No-ops when the airline has no roster rows, so airlines without an
  // FR24 sync keep the sheet tallies. lastUpdated is safe: stampLastUpdated is
  // ownership-gated and UA's owner is the scrape itself.
  refreshFleetMeta(db, airline);

  // The sheet got to these first. After the commit, and only for tails our own
  // checks still hold as something other than Starlink: the lag point, and the
  // tail's next discovery check moved to the front of the queue. A listing on
  // such a tail is shown nowhere until our own reads agree, and left alone it
  // is read at the verifier's pace of two to four days between readings;
  // discovery's is a day and a half. It is the same check, sooner: it claims
  // its slot from the check budget like any other, and the readings a
  // contradicted listing needs are unchanged. A look already due inside that
  // day and a half stays where it is: both jobs time their next reading from
  // the newest, so moved, every later reading of the tail runs earlier too
  // (20 listings like N78448's, newest reading hours old and the turn a day
  // off, cost 4 to 9 more checks over five to ten days). A reading of either
  // job under an hour old is the listing's look (sameLookReading), and the
  // turn stays where it was whatever its due time: read again minutes later
  // the page is the same.
  // `listedBefore` makes it once per listing, not once per hourly read, and
  // the stamp on the fleet row makes a tail dropped and listed again the same
  // listing. Strangers edit the sheet, so the moves are also capped over a
  // rolling day; both stamps are in the table, so a restart forgets neither.
  // A stamp ahead of the clock counts as recent: the cap can only err shut.
  const fleetStatus = db.query(
    "SELECT starlink_status, sheet_listed_at FROM united_fleet WHERE tail_number = ? AND airline = ?"
  );
  const noteListing = db.query(
    "UPDATE united_fleet SET sheet_listed_at = ?, sheet_relisted_at = NULL WHERE tail_number = ? AND airline = ?"
  );
  const noteRelisting = db.query(
    "UPDATE united_fleet SET sheet_relisted_at = ? WHERE tail_number = ? AND airline = ?"
  );
  const moveToFront = db.query(
    `UPDATE united_fleet
     SET next_check_after = CASE WHEN NOT ? AND COALESCE(next_check_after, 0) > ? THEN ?
                                 ELSE next_check_after END,
         discovery_priority = 1.0,
         sheet_bumped_at = ?
     WHERE tail_number = ? AND airline = ?`
  );
  const movedToday = (
    db
      .query("SELECT COUNT(*) AS n FROM united_fleet WHERE airline = ? AND sheet_bumped_at > ?")
      .get(airline, now - 24 * 3600) as { n: number }
  ).n;
  const movesLeft = Math.min(
    SHEET_LISTING_BUMPS_PER_SYNC,
    Math.max(0, SHEET_LISTING_BUMPS_PER_DAY - movedToday)
  );
  const movedToFront: string[] = [];
  for (const n of newlyListed) {
    const row = fleetStatus.get(n.tail, airline) as {
      starlink_status: string | null;
      sheet_listed_at: number | null;
    } | null;
    if (!row || row.starlink_status === "confirmed") continue;
    if (row.sheet_listed_at !== null && row.sheet_listed_at > now - SHEET_LISTING_NOTED_SECS) {
      // The same listing for the lag point and the queue, but the row that
      // stands now is this one: a ferry out of the fit line ties to it too.
      noteRelisting.run(now, n.tail, airline);
      continue;
    }
    noteListing.run(now, n.tail, airline);
    recordDiscoveryLag(db, n.tail, airline, "sheet", n.fleet);
    if (movedToFront.length < movesLeft) {
      const justRead = sameLookReading(db, n.tail, now) !== null;
      moveToFront.run(justRead ? 1 : 0, now + UNSETTLED_RECHECK_SECS, now, now, n.tail, airline);
      movedToFront.push(n.tail);
    }
  }
  if (movedToFront.length > 0) {
    info("Sheet listed tails our checks hold as not Starlink, discovery re-check moved up", {
      tails: movedToFront,
    });
  }
  // The read's notes may tie an exit we have seen, or no longer tie one our
  // own listing stands on.
  if (airline === "UA") reconcileFitLineListings(db, now);
  return null;
}

export function getMeta(db: Database, key: string, airline: string): string | null {
  const namespaced = db
    .query("SELECT value FROM meta WHERE key = ?")
    .get(`${airline}:${key}`) as MetaRow | null;
  if (namespaced?.value != null) return namespaced.value;
  const bare = db.query("SELECT value FROM meta WHERE key = ?").get(key) as MetaRow | null;
  return bare?.value ?? null;
}

export function setMeta(db: Database, key: string, value: string | number, airline: string): void {
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    `${airline}:${key}`,
    String(value)
  );
}

/** Per-job last-start stamps in `meta`, so a restart doesn't re-run a job
 * that isn't due (startJob's `stamps`). */
export function metaJobStamps(db: Database): JobStampStore {
  const key = (name: string) => `jobStartedAt:${name}`;
  return {
    read: (name) => {
      const v = getMeta(db, key(name), "ALL");
      const ms = v ? Date.parse(v) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    },
    write: (name, ms) => setMeta(db, key(name), new Date(ms).toISOString(), "ALL"),
  };
}

/**
 * Single enforcement point for lastUpdated ownership: stamps only when the
 * calling pipeline IS the registry-declared owner for the airline, so a
 * secondary writer (e.g. the daily fleet sync) can never mask a
 * dead primary pipeline's staleness.
 */
export function stampLastUpdated(db: Database, airline: string, writer: LastUpdatedOwner): void {
  stampLastUpdatedAt(db, airline, writer, new Date().toISOString());
}

/** stampLastUpdated with the source's own date: a community list is as fresh
 * as its curator's last edit, not as the day we happened to fetch it. */
export function stampLastUpdatedAt(
  db: Database,
  airline: string,
  writer: LastUpdatedOwner,
  iso: string
): void {
  if (lastUpdatedOwner(airline) === writer) {
    setMeta(db, "lastUpdated", new Date(iso).toISOString(), airline);
  }
}

/**
 * Recompute meta totals for an airline from its programme roster: the one
 * writer of the published totals. Callers: the sheet scrape (updateDatabase),
 * the fleet sync, the seeds, and boot (refreshSheetOwnedFleetMeta).
 * lastUpdated goes through stampLastUpdated as the "fleet-meta" writer, so it
 * moves only for airlines that writer owns.
 */
export function refreshFleetMeta(db: Database, airline: string): void {
  // Two-bucket meta shape: every non-mainline subfleet reports as express.
  const byFleet = countRoster(programmeRoster(db, airline), (t) =>
    t.fleet === "mainline" ? "mainline" : "express"
  );
  const none = { total: 0, equipped: 0 };
  const mainline = byFleet.get("mainline") ?? none;
  const express = byFleet.get("express") ?? none;
  const total = mainline.total + express.total;
  if (total === 0) return;
  const pct = (n: number, d: number) => (d > 0 ? ((n / d) * 100).toFixed(2) : "0.00");

  setMeta(db, "totalAircraftCount", total, airline);
  setMeta(db, "mainlineTotal", mainline.total, airline);
  setMeta(db, "mainlineStarlink", mainline.equipped, airline);
  setMeta(db, "mainlinePercentage", pct(mainline.equipped, mainline.total), airline);
  setMeta(db, "expressTotal", express.total, airline);
  setMeta(db, "expressStarlink", express.equipped, airline);
  setMeta(db, "expressPercentage", pct(express.equipped, express.total), airline);
  // Ownership-gated: writes lastUpdated only for airlines whose configured
  // owner is "fleet-meta" (the default). For UA the scrape owns the stamp, so
  // the updateDatabase call below can never steal it.
  stampLastUpdated(db, airline, "fleet-meta");
}

/**
 * Boot-time refresh for airlines whose totals otherwise move only when the
 * sheet scrape succeeds. A deploy can change the programme (a new exclusion),
 * and /fleet reads the roster live; without this the cached headline would
 * disagree with it until Google Sheets next answers. Limited to sheet-owned
 * airlines because for the rest refreshFleetMeta also stamps lastUpdated, and
 * a restart is not fresh data. A start that has no room or no lock to write
 * them goes on with the stored totals, all of them.
 */
export function refreshSheetOwnedFleetMeta(db: Database): void {
  for (const a of enabledAirlines()) {
    if (lastUpdatedOwner(a.code) !== "sheet-scrape") continue;
    try {
      db.transaction(() => refreshFleetMeta(db, a.code)).immediate();
    } catch (err) {
      if (!isWriteRefused(err)) throw err;
      // A lock refuses before anything is read, and pages count the same roster.
      programmeRoster(db, a.code);
      logError(`Fleet totals not refreshed at start for ${a.code}`, err);
    }
  }
}

export function getTotalCount(db: Database, airline: string): number {
  const v = getMeta(db, "totalAircraftCount", airline);
  return v ? Number.parseInt(v, 10) : 0;
}

function getMetaValue(db: Database, key: string, defaultValue: number, airline: string): number {
  const v = getMeta(db, key, airline);
  return v ? Number.parseFloat(v) : defaultValue;
}

export function getLastUpdated(db: Database, airline: string): string {
  return getMeta(db, "lastUpdated", airline) ?? new Date().toISOString();
}

export function getAirlineByTail(db: Database, airline?: AirlineFilter): Record<string, string> {
  const q = withAirline("SELECT TailNumber, airline FROM starlink_planes WHERE 1=1", airline);
  const rows = db.query(q.sql).all(...q.params) as { TailNumber: string; airline: string }[];
  return Object.fromEntries(rows.map((r) => [r.TailNumber, r.airline]));
}

// DateFound records when WE found the tail, not when the antenna went on.
// Bulk writers — seed batches (sheet_gid '*_seed'), type-rule settles, and
// FlyerTalk backfills — stamp a single run date across many tails, so any
// "recent installs" surface must exclude them or a one-day import reads as an
// install spike. (Set E made type_rule writes DateFound NULL; the predicate
// still excludes legacy 'type_deterministic' rows with a stamped date.)
// A FlyerTalk gid is a backfill only on its FIRST sync day; later runs add
// tails a few at a time as the thread reports them, which is organic discovery.
const FLYERTALK_FIRST_SYNC = `SELECT sheet_gid, MIN(substr(DateFound, 1, 10)) FROM starlink_planes
          WHERE sheet_gid LIKE 'flyertalk\\_%' ESCAPE '\\' AND DateFound IS NOT NULL
          GROUP BY sheet_gid`;
const INSTALL_FILTER = `DateFound IS NOT NULL
    AND (sheet_gid IS NULL OR (
      sheet_gid NOT LIKE '%\\_seed' ESCAPE '\\'
      AND sheet_gid <> 'type_deterministic'
      AND (sheet_gid NOT LIKE 'flyertalk\\_%' ESCAPE '\\'
        OR (sheet_gid, substr(DateFound, 1, 10)) NOT IN (${FLYERTALK_FIRST_SYNC}))
    ))`;

/** Gids that name a bulk writer. FlyerTalk rows are bulk only on the gid's
 * first sync day — isBulkRow is the per-row answer. */
export function isBulkGid(gid: string | null | undefined): boolean {
  return !!gid && /_seed$|^type_deterministic$|^flyertalk_/.test(gid);
}

/** First sync day (YYYY-MM-DD) per FlyerTalk gid: its backfill day. */
export function flyertalkFirstSyncDays(db: Database): Map<string, string> {
  const rows = db.query(FLYERTALK_FIRST_SYNC).values() as Array<[string, string]>;
  return new Map(rows);
}

/** JS mirror of INSTALL_FILTER's sheet_gid exclusions for non-SQL surfaces.
 * Agreement with the SQL is pinned in tests/vocabulary.test.ts. */
export function isBulkRow(
  gid: string | null | undefined,
  found: string | null | undefined,
  firstSyncDays: ReadonlyMap<string, string>
): boolean {
  if (!gid || !isBulkGid(gid)) return false;
  if (!gid.startsWith("flyertalk_")) return true;
  return !found || found.slice(0, 10) === firstSyncDays.get(gid);
}

// The tier is the one rule's (equippedTier, by its SQL twin), so the log's
// "listed, not yet verified" mark is /fleet's and can't be a second rule.
const installCols = () => `airline, TailNumber, aircraft as Aircraft, OperatedBy, DateFound,
    ${firstReadStampSql("starlink_planes")} AS first_read_at,
    CASE WHEN verified_wifi = 'Starlink' THEN starlink_settled_at END AS starlink_settled_at,
    ${shopExitColumnsSql("starlink_planes")},
    ${shopExitTimelineColumnsSql("starlink_planes")},
    ${listedSinceSql("starlink_planes")} AS listed_since,
    CASE WHEN verified_wifi IS NULL THEN (
      SELECT COUNT(*) FROM starlink_verification_log _sr
      WHERE _sr.tail_number = starlink_planes.TailNumber AND _sr.airline = starlink_planes.airline
        AND ${TAIL_CHECK_WHERE} AND has_starlink = 1) END AS starlink_reads,
    CASE WHEN ${observedStarlinkSql("starlink_planes.TailNumber", "starlink_planes.airline")}
      THEN 'verified' ELSE 'listed' END AS tier`;

/**
 * SQL: where a row stands in a take of the newest by news: the moment our
 * checks first settled it on Starlink, for a settle from `settlesFrom` (unix
 * seconds) on, else its found day. A settle that follows a clean Starlink read
 * from before the settling rule's window is no first one: N797SK read Starlink
 * from May 2026 on, had its verdict cleared for two days in December and was
 * settled again, which is news to nobody.
 */
const newsDaySql = (settlesFrom: number) => `CASE
    WHEN starlink_planes.verified_wifi = 'Starlink'
      AND starlink_planes.starlink_settled_at >= ${Math.trunc(settlesFrom)}
      AND NOT EXISTS (
        SELECT 1 FROM starlink_verification_log
        WHERE tail_number = starlink_planes.TailNumber AND airline = starlink_planes.airline
          AND source IN (${OBSERVED_WIFI_SOURCES.map((s) => `'${s}'`).join(", ")})
          AND has_starlink = 1 AND ${TAIL_CHECK_WHERE}
          AND checked_at < starlink_planes.starlink_settled_at - ${DEFAULT_CONSENSUS_RULE.windowDays * DAY_SEC})
    THEN strftime('%Y-%m-%dT%H:%M:%SZ', starlink_planes.starlink_settled_at, 'unixepoch')
    ELSE starlink_planes.DateFound END`;

/** The newest rows of the install log by found day or, given `settlesFrom`, by
 * newsDaySql. It decides which rows are taken, and no figure on them. */
export function getRecentInstalls(
  db: Database,
  airline: AirlineFilter,
  limit = 25,
  perAirlineCap?: number,
  settlesFrom?: number
): RecentInstall[] {
  const cols = installCols();
  const day = settlesFrom === undefined ? "starlink_planes.DateFound" : newsDaySql(settlesFrom);
  const filter = `${equippedSql("starlink_planes")} AND ${INSTALL_FILTER}`;
  if (perAirlineCap && perAirlineCap > 0) {
    const q = withAirline(
      `SELECT ${cols}, ${day} AS taken_by,
              ROW_NUMBER() OVER (PARTITION BY airline ORDER BY ${day} DESC) AS rn
       FROM starlink_planes WHERE ${filter}`,
      airline
    );
    return db
      .query(
        `SELECT airline, TailNumber, Aircraft, OperatedBy, DateFound, first_read_at,
                starlink_settled_at, tier, shop_exit,
                shop_exit_at, shop_exit_station, shop_exit_to, shop_exit_flight,
                shop_exit_ends_at, shop_exit_unread_since,
                shop_exit_counted_at, shop_exit_confirmed_at, listed_since, starlink_reads,
                shop_exit_fit_line
         FROM (${q.sql})
         WHERE rn <= ? ORDER BY taken_by DESC LIMIT ?`
      )
      .all(...q.params, perAirlineCap, limit) as RecentInstall[];
  }
  const q = withAirline(`SELECT ${cols} FROM starlink_planes WHERE ${filter}`, airline);
  return db
    .query(`${q.sql} ORDER BY ${day} DESC LIMIT ?`)
    .all(...q.params, limit) as RecentInstall[];
}

/**
 * getRecentInstalls' rows counted per airline and found day, with no window
 * and none of its per-row columns: what the "since your last visit" line
 * needs to count exactly the rows /newly-equipped lists (install-days.ts).
 * Same filter, so the two can't disagree on which rows there are.
 */
export function getInstallDayCounts(db: Database, airline: AirlineFilter): InstallDayCount[] {
  const q = withAirline(
    `SELECT airline, substr(DateFound, 1, 10) AS day, COUNT(*) AS n FROM starlink_planes
     WHERE ${equippedSql("starlink_planes")} AND ${INSTALL_FILTER}`,
    airline
  );
  return db.query(`${q.sql} GROUP BY airline, day`).all(...q.params) as InstallDayCount[];
}

/**
 * The install log's rows listed from `fromDay` to `toDay` (YYYY-MM-DD, both
 * inclusive), oldest first: what a month's account names. Same rows and tier
 * as getRecentInstalls, with no window, so the two pages can't disagree on
 * which planes a day added.
 */
export function getInstallsBetween(
  db: Database,
  airline: AirlineFilter,
  fromDay: string,
  toDay: string
): RecentInstall[] {
  const q = withAirline(
    `SELECT ${installCols()} FROM starlink_planes
     WHERE ${equippedSql("starlink_planes")} AND ${INSTALL_FILTER}
       AND substr(DateFound, 1, 10) BETWEEN ? AND ?
       AND substr(DateFound, 1, 10) = date(substr(DateFound, 1, 10))`,
    airline,
    undefined,
    [fromDay, toDay]
  );
  return db
    .query(`${q.sql} ORDER BY substr(DateFound, 1, 10), TailNumber`)
    .all(...q.params) as RecentInstall[];
}

/** The install log's rows of these tails, whatever their day. */
export function getInstallsOf(
  db: Database,
  airline: AirlineFilter,
  tails: readonly string[]
): RecentInstall[] {
  if (tails.length === 0) return [];
  const q = withAirline(
    `SELECT ${installCols()} FROM starlink_planes
     WHERE ${equippedSql("starlink_planes")} AND ${INSTALL_FILTER}
       AND TailNumber IN (SELECT value FROM json_each(?))`,
    airline,
    undefined,
    [JSON.stringify(tails)]
  );
  return db.query(`${q.sql} ORDER BY TailNumber`).all(...q.params) as RecentInstall[];
}

/**
 * Stamps united_fleet.listing_dropped_at on each of `tails` that no
 * starlink_planes row of `airline` names any more: the sheet took it back, a
 * discovery listing was purged on a later read, or a type rule named it an
 * exception. The sheet's hourly read deletes and rewrites its rows, so a
 * trigger would see every row go; the callers pass the tails listed before
 * their own deletes, and only a tail still unlisted after them is stamped.
 */
export function noteListingsDropped(
  db: Database,
  airline: string,
  tails: Iterable<string>,
  now = unixNow()
): void {
  const list = [...tails];
  if (list.length === 0) return;
  db.query(
    `UPDATE united_fleet SET listing_dropped_at = ?
     WHERE airline = ? AND tail_number IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (
         SELECT 1 FROM starlink_planes sp
         WHERE sp.TailNumber = united_fleet.tail_number AND sp.airline = united_fleet.airline)`
  ).run(now, airline, JSON.stringify(list));
}

/** How far back the pipeline lists planes counted on their shop exit, by the ferry's departure. */
export const SHOP_EXIT_LIST_SECS = 14 * DAY_SEC;

/**
 * United planes counted on their shop exit (shopExitTimelineColumnsSql) and
 * counted still, whose ferry left in the last 14 days or is still ahead,
 * newest first, one row per tail. A count taken back drops out, since it is
 * neither equipped nor stamped.
 */
export function getRecentShopExits(db: Database, airline: string, now = unixNow()): ShopExitRow[] {
  if (airline !== "UA") return [];
  const rows = db
    .query(
      `SELECT * FROM (
         SELECT TailNumber AS tail, aircraft, ${shopExitFactColumnsSql("starlink_planes")},
                ${shopExitTimelineColumnsSql("starlink_planes")}
         FROM starlink_planes
         WHERE airline = ? AND ${equippedSql("starlink_planes")}
       ) WHERE shop_exit_counted_at IS NOT NULL AND shop_exit_at > ?
       ORDER BY shop_exit_at DESC, tail`
    )
    .all(airline, now - SHOP_EXIT_LIST_SECS) as ShopExitRow[];
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.tail) && seen.add(r.tail));
}

/**
 * United planes our flight data saw leave a Starlink fit line that no list
 * names: no starlink_planes row of any source, so neither the community
 * sheet nor our count. Only a ferry (UA3850-UA3918) out of a line and type
 * whose exits count a listing (SHOP_EXIT_LINES), so a jet repositioning out
 * of an unmeasured shop, or a Wichita 737-900, is never shown on a guess. A
 * withdrawn ferry never left. Shown from the first sighting until five days
 * after the ferry (shopExitEndSql, the clock a counted exit keeps):
 * united.com still names the old provider for up to four days after a real
 * fit, so a read of it in that time says nothing, and the window, not a read,
 * ends the row. A listing ends it at once: the plane is then counted, or held
 * with its reason on the reported list. A listing taken back since the ferry
 * was seen keeps it off until a new ferry (likelyTakenBackSql). Never in a
 * count, the tail CSV, an API, MCP or the feed: only the pipeline and the
 * newly-equipped log read it.
 * Newest ferry first.
 */
export function getLikelyShopExits(
  db: Database,
  airline: string,
  now = unixNow()
): LikelyShopExitRow[] {
  if (airline !== "UA") return [];
  return db
    .query(
      `SELECT uf.tail_number AS tail, uf.aircraft_type AS aircraft,
              uf.shop_exit_at, uf.shop_exit_station, uf.shop_exit_to, uf.shop_exit_flight,
              uf.shop_exit_family,
              ${shopExitEndSql("uf", "?2")} AS shop_exit_ends_at,
              ${shopExitUnreadSinceSql("uf", "?2")} AS shop_exit_unread_since,
              (SELECT MIN(r.checked_at) FROM starlink_verification_log r
               WHERE r.tail_number = uf.tail_number AND r.airline = uf.airline
                 AND ${UNITED_STARLINK_READ_WHERE}
                 AND r.checked_at >= uf.shop_exit_seen_at) AS read_starlink_at
       FROM united_fleet uf
       WHERE uf.airline = ?1 AND uf.shop_exit_at IS NOT NULL AND uf.shop_exit_seen_at IS NOT NULL
         AND ${shopExitLineSql("uf")}
         AND uf.shop_exit_withdrawn_at IS NULL
         AND ${shopExitEndSql("uf", "?2")} > ?2
         AND NOT EXISTS (
           SELECT 1 FROM starlink_planes sp
           WHERE sp.TailNumber = uf.tail_number AND sp.airline = uf.airline)
         AND NOT ${likelyTakenBackSql("uf")}
       ORDER BY uf.shop_exit_at DESC, uf.tail_number`
    )
    .all(airline, now) as LikelyShopExitRow[];
}

/** Every equipped tail of one airline with its listed aircraft type, one row per tail. */
export function getEquippedTails(
  db: Database,
  airline: string
): Array<{ tail: string; aircraft: string | null }> {
  return db
    .query(
      `SELECT TailNumber AS tail, MAX(aircraft) AS aircraft FROM starlink_planes
       WHERE airline = ? AND ${equippedSql("starlink_planes")}
       GROUP BY TailNumber ORDER BY TailNumber`
    )
    .all(airline) as Array<{ tail: string; aircraft: string | null }>;
}

/**
 * Organic installs bucketed by calendar DAY (bulk writers excluded via
 * INSTALL_FILTER). Day, not month, because INSTALL_FILTER only knows the bulk
 * writers that label themselves: a mass import landing on a numeric Google
 * Sheets tab id (UA sheet_gid '13' stamped 121 tails on 2025-12-03) passes the
 * predicate and would chart as a real install spike. Only a per-day series can
 * see that shape, so the Install Rate Index detects it downstream
 * (excludeMassWriteDays) before it rolls up to months.
 *
 * A DateFound that is not a real calendar day is left out of the series (the
 * tail stays counted): one such row once took down every page that charts or
 * paces installs, and an empty one most of the site, since it sorts first and
 * becomes the series' opening month.
 */
export function getDailyInstalls(
  db: Database,
  airline: AirlineFilter
): { day: string; installs: number }[] {
  const q = withAirline(
    `SELECT substr(DateFound, 1, 10) AS day, COUNT(*) AS installs
     FROM starlink_planes
     WHERE ${equippedSql("starlink_planes")}
       AND ${INSTALL_FILTER}
       AND substr(DateFound, 1, 10) = date(substr(DateFound, 1, 10))`,
    airline
  );
  return db.query(`${q.sql} GROUP BY day ORDER BY day`).all(...q.params) as {
    day: string;
    installs: number;
  }[];
}

/**
 * Detect and record each newly equipped tail's FIRST OBSERVED revenue
 * departure. A candidate is an organically dated install (INSTALL_FILTER —
 * bulk seeds would fire dozens of fake scoops) whose earliest post-install
 * departure in upcoming_flights has now actually departed.
 *
 * A mainline ferry (mainlineFerrySql) is passed over: the first flight after it
 * is the plane's first with passengers.
 *
 * Two independent bounds, because `upcoming_flights` cannot answer "first" on
 * its own — it is a forward-only ~47h cache that updateFlights DELETEs per
 * tail, so its earliest row is simply the earliest flight still cached:
 *
 *  1. departure_log VETO (the load-bearing one). It is the archive of every
 *     upcoming_flights row before deletion, so a departure between DateFound
 *     and the candidate proves the candidate is not the first. Measured on the
 *     production snapshot before this veto existed: 14 of 14 inserted rows
 *     were wrong, each skipping 3–41 real departures. The table is kept
 *     forever, so a wrong claim never self-corrects — abstain instead.
 *     departure_log holds no flight number, so a departure is let off as a
 *     ferry only where the assignment log, kept for a week, has it as one.
 *  2. The 14-day DateFound gate, which keeps candidates inside departure_log's
 *     own 30-day retention. Past that the veto has nothing left to see and
 *     could not refute a fabricated first even in principle.
 *
 * departure_log only archives stored rows, and updateFlights holds back a
 * plane's legs that overlap another of its legs (withoutOverlappingLegs), so
 * a leg the plane may have flown can be missing from it. A held leg between
 * DateFound and the candidate (overlap_held_legs) is a departure the veto
 * cannot see, so the watch abstains for that tail as well.
 *
 * Only a lasting count names a first flight (lastingEquippedSql): a count on
 * a shop exit alone can be taken back five days on, and a row here would
 * outlive it.
 *
 * And only a flight the plane is known to have made (seenOnFlight): a plane
 * swapped off after our last read of it still holds the row at departure
 * time. The claim waits, on this job's next runs, for as long as the row does.
 *
 * Nor after a flight our own check had already read Starlink on
 * (readOnEarlierFlight): departure_log follows only the planes we count, so a
 * plane found on one flight and counted hours later has none of them there.
 *
 * Returns only the rows inserted by THIS call, so the caller can notify
 * exactly once per tail.
 */
export function recordFirstFlights(db: Database, now = unixNow()): FirstFlight[] {
  takeBackFirstFlights(db, now);
  const enabled = enabledAirlines().map((a) => a.code);
  const ph = placeholders(enabled);
  const raw = db
    .query(
      `SELECT c.tail_number, c.airline, c.flight_number, c.origin, c.destination, c.departed_at,
              c.arrives_at, c.read_at
       FROM (
         SELECT sp.TailNumber AS tail_number, sp.airline AS airline, sp.DateFound AS date_found,
                uf.flight_number, uf.departure_airport AS origin,
                uf.arrival_airport AS destination, uf.arrival_time AS arrives_at,
                uf.last_updated AS read_at,
                MIN(uf.departure_time) AS departed_at, sp.fleet AS fleet
         FROM starlink_planes sp
         JOIN upcoming_flights uf
           ON uf.tail_number = sp.TailNumber AND uf.airline = sp.airline
         WHERE ${lastingEquippedSql("sp")}
           AND ${INSTALL_FILTER}
           AND ${NOT_FORUM_DATED}
           AND sp.airline IN (${ph})
           AND sp.DateFound >= date(?, 'unixepoch', '-14 days')
           AND uf.flight_number IS NOT NULL
           AND uf.departure_airport IS NOT NULL
           AND uf.arrival_airport IS NOT NULL
           AND uf.departure_time >= strftime('%s', sp.DateFound)
           AND uf.departure_time <= ?
           AND NOT ${mainlineFerrySql("uf.flight_number", "sp.fleet")}
           AND NOT EXISTS (
             SELECT 1 FROM first_flights ff
             WHERE ff.tail_number = sp.TailNumber AND ff.airline = sp.airline
           )
         GROUP BY sp.TailNumber, sp.airline
       ) c
       WHERE NOT EXISTS (
         SELECT 1 FROM departure_log dl
         WHERE dl.tail_number = c.tail_number AND dl.airline = c.airline
           AND dl.departed_at >= strftime('%s', c.date_found)
           AND dl.departed_at < c.departed_at
           AND NOT EXISTS (
             SELECT 1 FROM flight_assignment_log fal
             WHERE fal.tail_number = dl.tail_number AND fal.departure_time = dl.departed_at
               AND fal.airline = dl.airline AND fal.departure_airport = dl.airport
               AND fal.withdrawn_at IS NULL
               AND ${mainlineFerrySql("fal.flight_number", "c.fleet")}
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM overlap_held_legs h
         WHERE h.tail_number = c.tail_number AND h.airline = c.airline
           AND h.departure_time >= strftime('%s', c.date_found)
           AND h.departure_time < c.departed_at
       )`
    )
    .all(...enabled, now, now) as FirstFlightCandidate[];
  // An earliest leg that isScheduledLeg refuses means abstain, not "try the next
  // one": only its airports speak against it, and they can be wrong.
  const candidates = raw.filter(
    (c) =>
      isScheduledLeg(db, c.airline, c.origin, c.destination) &&
      seenOnFlight(db, c) &&
      !readOnEarlierFlight(db, c)
  );
  if (candidates.length === 0) return [];

  const insert = db.query(
    `INSERT OR IGNORE INTO first_flights
       (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const recorded: FirstFlight[] = [];
  db.transaction(() => {
    for (const c of candidates) {
      const res = insert.run(
        c.tail_number,
        c.airline,
        c.flight_number,
        c.origin,
        c.destination,
        c.departed_at,
        now
      );
      if (res.changes > 0) {
        const { arrives_at: _, read_at: __, ...first } = c;
        recorded.push({ ...first, recorded_at: now });
      }
    }
  })();
  return recorded;
}

type FirstFlightCandidate = Omit<FirstFlight, "recorded_at"> & {
  arrives_at: number;
  read_at: number;
};

/**
 * Did the plane make the flight, not just hold it on our last read? Either a
 * schedule read made after the departure time listed the flight still, or the
 * ADS-B sweep saw the plane under the flight's number within its scheduled
 * time. A number can go on to a second leg after that time, on a plane that
 * flew only that one. On the evening of 22 Dec 2026, 9 of 124 United planes'
 * next departures were flown by another plane. The sweep follows United's
 * fleet alone, so for the other airlines only the read can tell.
 */
function seenOnFlight(db: Database, c: FirstFlightCandidate): boolean {
  if (c.read_at >= c.departed_at) return true;
  if (c.airline !== "UA") return false;
  const flight = slotFlightKey(c.flight_number, c.airline);
  return getAdsbFlightDrawsOfTail(db, c.tail_number, c.departed_at, c.arrives_at).some(
    (d) => d.flight_number === flight
  );
}

/**
 * Did united.com already show Starlink on this plane, for another flight, when
 * we checked it before this one left? A check looks at the plane's next flight
 * the site has a page for, so the other flight was nearly always the earlier
 * one. N37325 was read on UA393 on 10 Dec 2026, counted that night, and claimed
 * first on UA693: 3 of the 24 claims of the 30 days to 24 Dec. The read holds
 * no departure time, so an earlier day of the same number and route is not told
 * apart, nor is a later flight: one read before another was put in ahead of it
 * (N78003 on UA917 out of San Francisco, the day before its ferry in), or on a
 * check of the plane it was swapped with. Those claims are lost, since a wrong
 * one never self-corrects. A claim under a number the site has no page for is
 * not judged: the check would have passed it over for a later flight.
 */
function readOnEarlierFlight(db: Database, c: Omit<FirstFlight, "recorded_at">): boolean {
  const flight = slotFlightKey(c.flight_number, c.airline);
  if (c.airline !== "UA" || !flight || !/^UA\d+$/.test(flight)) return false;
  const route = `${icaoToIata(c.origin)}-${icaoToIata(c.destination)}`;
  const reads = db
    .query(
      `SELECT r.flight_number, r.route FROM starlink_verification_log r
       WHERE r.tail_number = ? AND r.airline = 'UA' AND r.checked_at < ?
         AND r.flight_number IS NOT NULL AND ${UNITED_STARLINK_READ_WHERE}
         AND NOT EXISTS (
           SELECT 1 FROM starlink_planes sp
           WHERE sp.TailNumber = r.tail_number AND sp.airline = r.airline
             AND ${mainlineFerrySql("r.flight_number", "sp.fleet")})`
    )
    .all(c.tail_number, c.departed_at) as Array<{ flight_number: string; route: string | null }>;
  return reads.some(
    (r) =>
      slotFlightKey(r.flight_number, "UA") !== flight || (r.route !== null && r.route !== route)
  );
}

/** A flight the plane hasn't flown this long after its time, it didn't fly. */
const FIRST_FLIGHT_LATEST_SEC = DAY_SEC;
/** Airborne under another number this near the departure time, it can't have made the flight. */
const FIRST_FLIGHT_CLASH_SEC = 2 * 3600;
/** The sweep's sightings expire one by one at their retention, the claimed
 * flight's own first: a claim is judged only while all of them are there. */
const FIRST_FLIGHT_JUDGED_SEC = (ADSB_FLIGHT_DRAW_RETENTION_DAYS - 1) * DAY_SEC;
/** The first run judges some 60 stored claims, of which swaps explain about
 * four (9 of 124 on 22 Dec 2026). Far more than that at once means the sweep
 * missed a stretch, not that the planes were swapped. */
const FIRST_FLIGHTS_TAKEN_BACK_MAX = 10;

/**
 * Take back a United first flight that the ADS-B sweep contradicts: in the two
 * hours after its departure time the plane was in the air under another
 * number, and in the day after it never flew the claimed one. Claims made
 * before seenOnFlight rested on the schedule alone. One the sweep saw nothing
 * of stays. So does one stored under a partner's ticket code (OO5786): FR24
 * gave no callsign for it or one with a letter in it (pickFlightNumber), which
 * the sweep never keeps. The row is marked and not deleted, so it can be shown
 * again and the tail is not claimed a second time.
 */
function takeBackFirstFlights(db: Database, now: number): void {
  const claims = db
    .query(
      `SELECT tail_number, airline, flight_number, origin, destination, departed_at, recorded_at
       FROM first_flights
       WHERE airline = 'UA' AND withdrawn_at IS NULL AND departed_at < ? AND departed_at > ?`
    )
    .all(now - FIRST_FLIGHT_LATEST_SEC, now - FIRST_FLIGHT_JUDGED_SEC) as FirstFlight[];
  const wrong: Array<{ claim: FirstFlight; flew: string }> = [];
  for (const c of claims) {
    if (!/^(UA|[A-Z]{3})\d+$/.test(c.flight_number)) continue;
    const flight = slotFlightKey(c.flight_number, c.airline);
    const seen = getAdsbFlightDrawsOfTail(
      db,
      c.tail_number,
      c.departed_at - FIRST_FLIGHT_CLASH_SEC,
      c.departed_at + FIRST_FLIGHT_LATEST_SEC
    );
    if (seen.some((d) => d.flight_number === flight)) continue;
    const other = seen.find(
      (d) => d.last_seen >= c.departed_at && d.first_seen < c.departed_at + FIRST_FLIGHT_CLASH_SEC
    );
    if (other) wrong.push({ claim: c, flew: other.flight_number });
  }
  if (wrong.length > FIRST_FLIGHTS_TAKEN_BACK_MAX) {
    info(`First flights: ${wrong.length} contradicted at once, so none taken back`);
    return;
  }
  const mark = db.query(
    "UPDATE first_flights SET withdrawn_at = ? WHERE tail_number = ? AND airline = ?"
  );
  for (const { claim: c, flew } of wrong) {
    mark.run(now, c.tail_number, c.airline);
    info(
      `First flight taken back for ${c.tail_number} (${c.airline}): ${c.flight_number} ${c.origin}→${c.destination} at ${c.departed_at}, but it flew ${flew}`
    );
  }
}

/** First observed post-install departures for a set of tails. Rows recorded
 * before the ferry/charter, forum-date and earlier-read rules are held to them on read. */
export function getFirstFlights(
  db: Database,
  tails: readonly string[],
  airline: AirlineFilter
): FirstFlight[] {
  if (tails.length === 0) return [];
  const ph = placeholders(tails);
  const q = withAirline(
    `SELECT ff.tail_number, ff.airline, ff.flight_number, ff.origin, ff.destination,
            ff.departed_at, ff.recorded_at
     FROM first_flights ff
     WHERE ff.withdrawn_at IS NULL AND ff.tail_number IN (${ph})
       AND NOT EXISTS (
         SELECT 1 FROM starlink_planes sp
         WHERE sp.TailNumber = ff.tail_number
           AND (NOT (${NOT_FORUM_DATED}) OR ${mainlineFerrySql("ff.flight_number", "sp.fleet")})
       )`,
    airline,
    "ff",
    [...tails]
  );
  return (db.query(q.sql).all(...q.params) as FirstFlight[]).filter(
    (f) => isScheduledLeg(db, f.airline, f.origin, f.destination) && !readOnEarlierFlight(db, f)
  );
}

// A FlyerTalk DateFound is the day a forum post named the tail, not an install
// date, so "first departure after it" is just the next flight.
const NOT_FORUM_DATED = `(sp.sheet_gid IS NULL OR sp.sheet_gid NOT LIKE 'flyertalk\\_%' ESCAPE '\\')`;

/**
 * A flight of United's own jets under a number from its Express range
 * or the partners' above it (UA3000-6999, partner-numbers.ts): a ferry or a delivery,
 * which nobody can book. Not UA3000-3099, though: United puts replacement
 * flights there, with passengers (UA3010 took UA875's from Fairbanks to San
 * Francisco on 9 Dec 2026).
 *
 * isScheduledLeg goes by airports and misses the ferries: San Antonio-San
 * Francisco (N78013's UA3908) is also sold, and abroad there is no census. On
 * 22 Dec 2026 none of our Starlink jets' 3,007 coming flights had such a number,
 * and 10 of the 72 first flights shown did. The number alone won't do: it is
 * Express's own, and a partner's flight can be stored as UA5352
 * (pickFlightNumber).
 */
const mainlineFerrySql = (flightNumber: string, fleet: string) =>
  `(${fleet} IS 'mainline' AND (${flightNumber} GLOB 'UA[3-6][0-9][0-9][0-9]'
     OR ${flightNumber} GLOB 'UAL[3-6][0-9][0-9][0-9]')
     AND ${flightNumber} NOT GLOB '*30[0-9][0-9]')`;

/**
 * Is this a leg the airline schedules? A tail leaving a mod station positions
 * on a ferry number (UA38xx MLB→ORD, 19 numbers on a pair United never sells)
 * and a regional charter (BOI→GNV) is a departure, but no passenger's first
 * Starlink flight. The BTS T-100 census is United's only schedule census, and
 * it covers domestic pairs only, so every other leg passes.
 *
 * Absence from the census is not evidence on its own: it lags months behind
 * (data to 2026-06 in September) and misses thin pairs, so BFL-LAX, flown
 * daily, read as a charter. A pair outside it is unscheduled only when
 * something says so: it leaves a mod station, it shares a ferry number with a
 * mod-station departure (IAB-ORD on MLB-ORD's UA38xx), or every number seen on
 * it was seen on one day only.
 */
export function isScheduledLeg(
  db: Database,
  airline: string,
  origin: string,
  dest: string
): boolean {
  if (airline !== "UA") return true;
  if (airportCountry(origin) !== "US" || airportCountry(dest) !== "US") return true;
  if (
    db
      .query("SELECT 1 FROM bts_monthly_routes WHERE origin = ? AND dest = ? LIMIT 1")
      .get(origin, dest)
  ) {
    return true;
  }
  const stations = modStations(db, airline);
  if (stations.includes(origin)) return false;
  const seen = db
    .query(
      `SELECT fr.flight_number, fr.last_seen_at - fr.first_seen_at AS span,
              EXISTS (
                SELECT 1 FROM flight_routes m
                WHERE m.flight_number = fr.flight_number
                  AND m.origin IN (SELECT value FROM json_each(?))
              ) AS ferry
       FROM flight_routes fr WHERE fr.origin = ? AND fr.destination = ?`
    )
    .all(JSON.stringify(stations), origin, dest) as Array<{
    flight_number: string;
    span: number;
    ferry: number;
  }>;
  if (seen.length === 0) return true;
  if (seen.some((r) => r.ferry === 1)) return false;
  return seen.some((r) => r.span >= DAY_SEC);
}

/** Departures one way in a month that make a route sold: one a week. */
const CENSUS_ROUTE_MIN_DEPARTURES = 4;

/**
 * Does the last year of the BTS census leave a pair out, either way round? Then
 * what we hold of it is a ferry, a team charter or a diversion (Tampa-Milwaukee,
 * UA3784), and no traveller can book it. The census covers United's domestic
 * pairs only: false for a pair with an end abroad, and where no month is in.
 */
export function leftOutOfRouteCensus(
  db: Database,
  origin: string,
  dest: string,
  now: number
): boolean {
  if (airportCountry(origin) !== "US" || airportCountry(dest) !== "US") return false;
  const since = isoDateDaysAgo(365, now).slice(0, 7);
  const row = db
    .query(
      `SELECT EXISTS (SELECT 1 FROM bts_monthly_routes WHERE month >= ?1) AS held,
              EXISTS (SELECT 1 FROM bts_monthly_routes
                      WHERE ((origin = ?2 AND dest = ?3) OR (origin = ?3 AND dest = ?2))
                        AND month >= ?1 AND performed >= ?4) AS sold`
    )
    .get(since, origin, dest, CENSUS_ROUTE_MIN_DEPARTURES) as { held: number; sold: number };
  return row.held === 1 && row.sold === 0;
}

/** A departure is polled from two days ahead until it lands, so sightings
 * closer together than this can all be of one flight. */
const ONE_FLIGHT_SPAN_SEC = 3 * DAY_SEC;

/**
 * Was every flight we logged of this number on this pair one that nobody could
 * book? The number and the plane tell: one of United's own jets on an Express
 * number (mainlineFerrySql), or an operator's jet on a number outside the range
 * United sells it under (SkyWest's SKW644, stored as UA644). None of the
 * 2,995,821 United flights in the BTS files of November 2024 to October 2026 is
 * either. By the plane's type, not its fleet: a tail we first met on a flight
 * takes its fleet from that flight's number (admitSightedTails). False where
 * nothing is logged, a plane's type isn't known, or the airline has no number
 * range on file.
 */
function onlyUnsoldFlights(
  db: Database,
  airline: string,
  flightNumber: string,
  origin: string,
  destination: string
): boolean {
  const cfg = AIRLINES[airline];
  const own = OWN_NUMBERS[airline];
  if (!cfg || !own) return false;
  const arm = (table: string) =>
    `SELECT tail_number FROM ${table}
     WHERE airline = ?4 AND flight_number = ?1
       AND departure_airport = ?2 AND arrival_airport = ?3`;
  const flights = db
    .query(
      `SELECT ${tailAircraftTypeSql("l.tail_number", "?4")} AS type
       FROM (${arm("flight_assignment_log")} UNION ALL ${arm("flown_assignments")}) l`
    )
    .all(flightNumber, origin, destination, airline) as { type: string | null }[];
  const n = Number.parseInt(flightNumber.slice(cfg.iata.length), 10);
  const unsold = {
    express: n < own.expressFirst || n > own.last,
    mainline: n >= 3100 && n <= 6999,
  } as Record<string, boolean>;
  return (
    flights.length > 0 &&
    flights.every((f) => f.type !== null && unsold[cfg.classifyFleet?.(f.type) ?? ""])
  );
}

/**
 * A pair's records without the flights that nobody could book. SkyWest took a
 * new jet home from Northwest Arkansas to Tucson, stored as UA644, and
 * assistants went on calling it an occasional nonstop. A number leaves when it
 * was seen once (all within ONE_FLIGHT_SPAN_SEC), over a week ago, on a pair
 * left out of the route census, and either its plane says that nobody could
 * book it (onlyUnsoldFlights) or the census holds a month after the last
 * sighting's.
 *
 * Seen once on such a pair won't do alone: the census runs two to three months
 * behind, and we follow Starlink planes, so a route just begun and flown daily
 * on other planes looks the same (Washington-Lynchburg, begun March 2026).
 * Told by time, not by seen_count, which every poll of one flight raises. The
 * rows stay: the flight's own page still tells of them.
 */
export function withoutOneOffFlights<
  T extends { flight_number: string; first_seen_at: number; last_seen_at: number },
>(db: Database, airline: string, origin: string, destination: string, rows: T[]): T[] {
  const once = (r: T) => r.last_seen_at - r.first_seen_at < ONE_FLIGHT_SPAN_SEC;
  if (airline !== "UA" || !rows.some(once)) return rows;
  if (!leftOutOfRouteCensus(db, origin, destination, unixNow())) return rows;
  const weekAgo = getObservationAnchor(db, airline) - ROUTE_RECENT_SEC;
  const { newest } = db.query("SELECT MAX(month) AS newest FROM bts_monthly_routes").get() as {
    newest: string;
  };
  const monthOf = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 7);
  return rows.filter(
    (r) =>
      !once(r) ||
      r.last_seen_at >= weekAgo ||
      (newest <= monthOf(r.last_seen_at) &&
        !onlyUnsoldFlights(db, airline, r.flight_number, origin, destination))
  );
}

export interface HubAirlineStat {
  code: string;
  starlink: number;
  total: number;
  fleetTotal: number;
  installs30d: number;
}

/**
 * Memoized per request on the airline codes, plus `now` only when a caller
 * pins one. A defaulted clock stays out of the key: the first read fixes the
 * visit's time, so a render that crosses a second boundary doesn't read again.
 * The memo dies with the request, so the next visit still reads fresh.
 */
export function getHubStats(
  db: Database,
  codes: readonly string[],
  now?: number
): HubAirlineStat[] {
  const key = `hubStats:${codes.join(",")}${now === undefined ? "" : `:${now}`}`;
  return requestMemo(db, key, () => readHubStats(db, codes, now ?? unixNow())).map((s) => ({
    ...s,
  }));
}

function readHubStats(db: Database, codes: readonly string[], now: number): HubAirlineStat[] {
  const ph = placeholders(codes);
  const fleet = [...countRoster(programmeRoster(db, codes), (t) => t.airline)]
    .map(([airline, c]) => ({ airline, total: c.total }))
    .sort((a, b) => a.airline.localeCompare(b.airline));
  // Equipped count from starlink_planes — the authoritative table — not from
  // united_fleet.starlink_status, which lags during reconcile cycles. Same
  // source /api/fleet-summary uses, so the cards never contradict it.
  const equipped = db
    .query(
      `SELECT airline, COUNT(*) n FROM starlink_planes
       WHERE ${equippedSql("starlink_planes")}
         AND airline IN (${ph})
       GROUP BY airline`
    )
    .all(...codes) as { airline: string; n: number }[];
  const equippedBy = Object.fromEntries(equipped.map((r) => [r.airline, r.n]));
  const v = db
    .query(
      `SELECT airline, COUNT(*) n FROM starlink_planes
       WHERE DateFound >= ?
         AND ${equippedSql("starlink_planes")}
         AND ${INSTALL_FILTER}
         AND airline IN (${ph})
       GROUP BY airline`
    )
    .all(isoDateDaysAgo(TRAILING_WINDOW_DAYS, now), ...codes) as { airline: string; n: number }[];
  const v30 = Object.fromEntries(v.map((r) => [r.airline, r.n]));
  return fleet.map((f) => {
    const starlink = equippedBy[f.airline] ?? 0;
    return {
      code: f.airline,
      starlink,
      total: getTotalCount(db, f.airline) || f.total,
      fleetTotal: f.total,
      installs30d: v30[f.airline] ?? 0,
    };
  });
}

/**
 * Equipped-tail count without hydrating the rows. Callers that only wanted
 * `.length` were materializing the whole roster — cheap once, but the install
 * gates run it per airline on every HTML render, and on the hub that is once
 * per public tenant per request.
 */
export function countStarlinkPlanes(db: Database, airline?: AirlineFilter): number {
  const q = withAirline(
    `SELECT COUNT(*) AS n FROM starlink_planes sp WHERE ${equippedSql("sp")}`,
    airline
  );
  return (db.query(q.sql).get(...q.params) as { n: number }).n;
}

/**
 * The counted tails the one tier rule calls "listed": no settled reading of
 * ours names Starlink on them (observedStarlinkSql, equippedTier's SQL twin).
 * For a list that shows getStarlinkPlanes' rows and has to mark them as /fleet
 * does; those rows are /api/data's own, so the tier can't ride on them.
 */
export function getListedTierTails(db: Database, airline?: AirlineFilter): string[] {
  const q = withAirline(
    `SELECT DISTINCT sp.TailNumber AS tail FROM starlink_planes sp
     WHERE ${equippedSql("sp")} AND NOT ${observedStarlinkSql("sp.TailNumber", "sp.airline")}`,
    airline,
    "sp"
  );
  return (db.query(q.sql).all(...q.params) as Array<{ tail: string }>).map((r) => r.tail);
}

export function getStarlinkPlanes(db: Database, airline?: AirlineFilter): Aircraft[] {
  const q = withAirline(
    `SELECT aircraft as Aircraft,
            wifi as WiFi,
            sheet_gid,
            sheet_type,
            DateFound,
            TailNumber,
            OperatedBy,
            fleet
     FROM starlink_planes sp
     WHERE ${equippedSql("sp")}`,
    airline
  );
  return db.query(`${q.sql} ORDER BY DateFound DESC`).all(...q.params) as Aircraft[];
}

/**
 * Get ALL starlink_planes including mismatches (verified_wifi = 'None'/'Panasonic'/etc).
 * Used by the verifier and flight-updater so mismatched planes can still be
 * re-verified and self-heal if United's data changes.
 */
export function getAllStarlinkPlanes(db: Database, airline?: AirlineFilter): Aircraft[] {
  const q = withAirline(
    `SELECT aircraft as Aircraft,
            wifi as WiFi,
            sheet_gid,
            sheet_type,
            DateFound,
            TailNumber,
            OperatedBy,
            fleet,
            verified_wifi
     FROM starlink_planes
     WHERE 1=1`,
    airline
  );
  return db.query(`${q.sql} ORDER BY DateFound DESC`).all(...q.params) as Aircraft[];
}

export function getFleetStats(db: Database, airline: string): FleetStats {
  // Get totals from spreadsheet data (accurate for fleet size)
  const expressTotal = getMetaValue(db, "expressTotal", 0, airline);
  const mainlineTotal = getMetaValue(db, "mainlineTotal", 0, airline);

  // `starlink` is the per-fleet slice of getStarlinkPlanes() so the hero rings
  // satisfy express + mainline = headline. `unverified` is how many of those
  // rows are in the "listed" tier. Where our own check reads Wi-Fi that is the
  // one tier rule (equippedTier), so the figure is /fleet's "listed, not yet
  // verified". It once read the roster's status here too, and gave 6 where
  // /fleet gave 7 (Nov 2026). An airline settled by aircraft type has no such
  // tier (verifierReadsWifi), and keeps the roster's status.
  const cfg = AIRLINES[airline];
  const tiered = !!cfg && verifierReadsWifi(cfg);
  const observed = observedStarlinkSql("sp.TailNumber", "sp.airline");
  const q = withAirline(
    tiered
      ? `SELECT
       sp.fleet,
       SUM(CASE WHEN ${observed} THEN 1 ELSE 0 END) as confirmed,
       SUM(CASE WHEN ${observed} THEN 0 ELSE 1 END) as unverified
     FROM starlink_planes sp
     WHERE ${equippedSql("sp")}`
      : `SELECT
       sp.fleet,
       SUM(CASE WHEN uf.starlink_status = 'confirmed' THEN 1 ELSE 0 END) as confirmed,
       SUM(CASE WHEN uf.starlink_status IS NOT 'confirmed' THEN 1 ELSE 0 END) as unverified
     FROM starlink_planes sp
     LEFT JOIN united_fleet uf ON sp.TailNumber = uf.tail_number
     WHERE ${equippedSql("sp")}`,
    airline,
    "sp"
  );
  const rows = db.query(`${q.sql} GROUP BY sp.fleet`).all(...q.params) as Array<{
    fleet: string;
    confirmed: number;
    unverified: number;
  }>;

  // FleetStats has a fixed two-bucket shape (express/mainline). Per-airline
  // subfleet labels vary ("express", "horizon", ...) so anything non-mainline
  // rolls into express. The original label survives on starlink_planes.fleet
  // for UI badges (e.g. as.tsx reads p.fleet === "horizon").
  const express = rows
    .filter((r) => r.fleet !== "mainline")
    .reduce(
      (a, r) => ({ confirmed: a.confirmed + r.confirmed, unverified: a.unverified + r.unverified }),
      {
        confirmed: 0,
        unverified: 0,
      }
    );
  const mainline = rows.find((r) => r.fleet === "mainline") ?? { confirmed: 0, unverified: 0 };
  const expressStarlink = express.confirmed + express.unverified;
  const mainlineStarlink = mainline.confirmed + mainline.unverified;

  return {
    express: {
      total: expressTotal,
      starlink: expressStarlink,
      unverified: express.unverified,
      percentage: expressTotal > 0 ? (expressStarlink / expressTotal) * 100 : 0,
    },
    mainline: {
      total: mainlineTotal,
      starlink: mainlineStarlink,
      unverified: mainline.unverified,
      percentage: mainlineTotal > 0 ? (mainlineStarlink / mainlineTotal) * 100 : 0,
    },
  };
}

export interface FleetRosterEntry {
  tail_number: string;
  aircraft_type: string;
  verified_wifi: string | null;
}

/**
 * The scoped carrier's typed airframe roster from united_fleet. The predictor
 * derives each tail's current Starlink status from the verification log
 * (point-in-time in backtests); verified_wifi is only the fallback for tails
 * the log has never observed.
 */
export function getFleetRoster(db: Database, airline?: AirlineFilter): FleetRosterEntry[] {
  const q = withAirline(
    `SELECT tail_number, aircraft_type, verified_wifi FROM united_fleet
     WHERE aircraft_type IS NOT NULL AND aircraft_type <> ''`,
    airline
  );
  return db.query(q.sql).all(...q.params) as FleetRosterEntry[];
}

/**
 * The fleet the odds count: getFleetRoster plus the tails whose type we don't
 * hold, with an empty type, which reads as the family "unknown". Left out, a
 * plane without Starlink vanished from its flights' history while the Starlink
 * planes on the same numbers still counted, so the odds came out too high.
 *
 * A tail only the sheet's Future tab names stays out until we see it on a
 * United number: it may still fly for another airline, whose callsigns read as
 * United's numbers (keptAdsbDraws).
 */
export function getOddsRoster(db: Database, airline: string, now = unixNow()): FleetRosterEntry[] {
  return db
    .query(
      `SELECT tail_number, COALESCE(aircraft_type, '') AS aircraft_type, verified_wifi
       FROM united_fleet
       WHERE airline = ?2 AND (COALESCE(aircraft_type, '') <> ''
         OR NOT ${heldUnsightedSql("united_fleet", airline, "?1", ["sheet_future"])})`
    )
    .all(now, airline) as FleetRosterEntry[];
}

/** Tails without Starlink that nothing speaks for either way: no type held, and
 * no reading of their Wi-Fi. The odds count them as planes without, and a page
 * that names one says "Not confirmed", never "No Starlink". */
export function getUnreadUntypedTails(db: Database, airline: AirlineFilter): Set<string> {
  const q = withAirline(
    `SELECT tail_number FROM united_fleet
     WHERE COALESCE(aircraft_type, '') = '' AND starlink_status = 'unknown'
       AND verified_wifi IS NULL`,
    airline
  );
  const rows = db.query(q.sql).all(...q.params) as { tail_number: string }[];
  return new Set(rows.map((r) => r.tail_number));
}

// FR24 has shipped epoch-0 / half-parsed departure rows before. Enforce the
// floor at the insert so the invariant lives in the table, not on every read.
const MIN_VALID_DEPARTURE_TS = 946684800; // 2000-01-01

type FlightWrite = Pick<
  Flight,
  "flight_number" | "departure_airport" | "arrival_airport" | "departure_time" | "arrival_time"
> & {
  /** When the leg left, from the lookup's real departure; absent before. */
  departed_at?: number | null;
  /** The feed lists the leg as cancelled: it is no part of the tail's schedule. */
  cancelled?: true;
};

/**
 * The airports are the aircraft lookup's text, and route pages, /api/routes,
 * check-flight, MCP, the feeds and .ics all print what is stored here, so the
 * check sits at the write: trimmed, and a leg without two airport codes is
 * skipped, never stored with an airport blanked. The lookup's parse already
 * drops a leg with no airport, so no reader handles an empty one: it would
 * print "SFO → ", fold into another leg's departure slot and log a departure
 * at no airport.
 */
function withAirportCodes(flights: readonly FlightWrite[]): FlightWrite[] {
  const out: FlightWrite[] = [];
  for (const f of flights) {
    const departure_airport = f.departure_airport?.trim();
    const arrival_airport = f.arrival_airport?.trim();
    if (!isAirportCode(departure_airport) || !isAirportCode(arrival_airport)) continue;
    out.push({ ...f, departure_airport, arrival_airport });
  }
  return out;
}

function scheduleAirline(db: Database, tailNumber: string): string {
  return (
    (
      db.query("SELECT airline FROM starlink_planes WHERE TailNumber = ?").get(tailNumber) as
        | { airline: string }
        | undefined
    )?.airline ??
    (
      db.query("SELECT airline FROM united_fleet WHERE tail_number = ?").get(tailNumber) as
        | { airline: string }
        | undefined
    )?.airline ??
    "UA"
  );
}

/**
 * A read of the tail that lists nothing ahead, only legs cancelled before now:
 * they are taken back, and the rest of its schedule is left to the rules for
 * an empty read (dropUnconfirmedSchedule).
 */
export function noteCancelledLegs(db: Database, tailNumber: string, given: FlightWrite[]): void {
  const cancelled = withAirportCodes(given).filter(
    (f) => f.cancelled && f.departure_time >= MIN_VALID_DEPARTURE_TS
  );
  if (cancelled.length === 0) return;
  const airline = scheduleAirline(db, tailNumber);
  db.transaction(() => notePlaneCancellations(db, airline, tailNumber, cancelled, [], unixNow()))();
}

/**
 * Stores a read of the tail's schedule. `landed` is the legs the read says the
 * plane has flown, from a caller that asked for them. Returns how many legs were
 * held back for overlapping another of the tail's legs.
 */
export function updateFlights(
  db: Database,
  tailNumber: string,
  given: FlightWrite[],
  landed?: FlightWrite[]
): number {
  const now = unixNow();
  const flights = withAirportCodes(given);
  if (flights.length < given.length) {
    info(
      `updateFlights ${tailNumber}: dropped ${given.length - flights.length} rows without airport codes`
    );
  }
  const timed = flights.filter((f) => f.departure_time >= MIN_VALID_DEPARTURE_TS);
  if (timed.length < flights.length) {
    info(`updateFlights ${tailNumber}: dropped ${flights.length - timed.length} pre-2000 rows`);
  }
  const dated = timed.filter((f) => !f.cancelled);
  const cancelled = timed.filter((f) => f.cancelled);
  const airline = scheduleAirline(db, tailNumber);

  const collapsed = collapseTailDepartures(airline, dated);
  const valid = withoutOverlappingLegs(collapsed);
  const held = collapsed.length - valid.length;
  if (held > 0) {
    info(`updateFlights ${tailNumber}: held back ${held} legs that overlap another of its legs`);
  }
  const cfg = AIRLINES[airline];
  db.transaction(() => {
    // Before the assignment log reads the tail's flag: a ferry out of an
    // installation line can be what counts the tail (sql/equipped.ts, 7).
    noteShopExit(db, tailNumber, airline, dated, now);
    // Before the archive, which counts a stored leg whose time has passed as flown.
    notePlaneCancellations(db, airline, tailNumber, cancelled, dated, now);
    archivePastDepartures(db, now, tailNumber);
    // departure_log never sees a held leg; the first-flight watch reads these.
    if (held > 0) {
      const kept = new Set(valid);
      const noteHeld = db.query(
        `INSERT OR IGNORE INTO overlap_held_legs (tail_number, airline, departure_time, held_at)
         VALUES (?, ?, ?, ?)`
      );
      for (const f of collapsed) {
        if (!kept.has(f)) noteHeld.run(tailNumber, airline, f.departure_time, now);
      }
    }
    // A flight taken off this plane changes its dated page as much as one
    // put on, and only the second reaches the aircraft log's writer.
    const dropped = db
      .query(
        "SELECT flight_number, departure_airport, departure_time FROM upcoming_flights WHERE tail_number = ?"
      )
      .all(tailNumber) as Array<{
      flight_number: string;
      departure_airport: string;
      departure_time: number;
    }>;
    noteAssignmentWrites(
      db,
      dropped.map((f) => ({
        flight_number: f.flight_number,
        dep_date: departureLocalDate(f.departure_airport, f.departure_time),
      }))
    );
    db.query("DELETE FROM upcoming_flights WHERE tail_number = ?").run(tailNumber);

    if (valid.length > 0) {
      const insertStmt = db.query(`
        INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const flight of valid) {
        insertStmt.run(
          tailNumber,
          flight.flight_number,
          flight.departure_airport,
          flight.arrival_airport,
          flight.departure_time,
          flight.arrival_time,
          now,
          airline
        );
      }
      logFlightAssignments(db, airline, tailNumber, valid, now, now, "poll");
      noteAssignmentWrites(db, withdrawReplacedLegs(db, tailNumber, dated, valid, now, landed));
    }

    // Mirror routes into the long-lived flight_routes cache so it accumulates
    // independently of the FR24 cache-miss path in mcp-server.lookupFlightRoutes.
    // Stored under the marketing-carrier code (UA123) — that's what
    // getCachedFlightRoutes is queried with. All rows with valid airports feed
    // it: a half-parsed departure_time invalidates the schedule row, not the
    // route knowledge, and so does a leg held back for overlapping another.
    for (const flight of flights) {
      if (!flight.flight_number || !flight.departure_airport || !flight.arrival_airport) continue;
      const normalized = cfg
        ? rowFlightNumber(cfg, flight.flight_number)
        : flight.flight_number.trim().toUpperCase();
      const dur =
        flight.arrival_time > flight.departure_time &&
        flight.departure_time >= MIN_VALID_DEPARTURE_TS
          ? flight.arrival_time - flight.departure_time
          : null;
      cacheFlightRoute(db, normalized, flight.departure_airport, flight.arrival_airport, dur, now);
    }
  }).immediate();
  return held;
}

/**
 * The least age of a tail's legs still ahead, since the read that listed
 * them, before an empty read may take them off: needsFlightCheck's longest
 * wait between reads of a tail with flights. In production the saturated
 * queue comes round every tail about every 8.3 hours (18-21 Dec 2026), so
 * the read count below is what holds a blank answer; this floor holds it
 * where reads come faster.
 */
export const UNCONFIRMED_SCHEDULE_HOLD_SEC = 8 * 3600;

/** At this share of an airline's listed tails with nothing from their latest
 * read, the source is taken to be at fault, not the planes parked. Over any
 * lap of 8 to 22 Dec 2026 the most was 9% for United, 9% for Alaska, 8% for
 * Hawaiian, 28% for Air France and 33% for Qatar. */
const BLANK_SOURCE_SHARE = 0.4;
/** An airline with fewer tails read than this is too small to judge. */
const BLANK_SOURCE_MIN_TAILS = 20;

/**
 * Whether the schedule source has stopped answering for much of this tail's
 * airline: a second empty read then says nothing about the plane itself. An
 * errored read counts like an empty one, as neither lists a flight.
 *
 * Each tail counts once, by its latest read. A first blank read takes nothing
 * off, so a blank source is seen while the queue is on its first lap through
 * it, before second reads come. The reads are stored, so a restart loses none.
 */
export function scheduleSourceBlank(db: Database, tailNumber: string): boolean {
  return mostReadsFailed(
    db,
    "SELECT airline FROM starlink_planes WHERE TailNumber = ?",
    tailNumber
  );
}

/** The same of a whole airline. */
export const airlineScheduleBlank = (db: Database, airline: string): boolean =>
  mostReadsFailed(db, "SELECT ?", airline);

function mostReadsFailed(db: Database, airlineSql: string, param: string): boolean {
  const { tails, failed } = db
    .query(
      `SELECT COUNT(*) AS tails, COALESCE(SUM(last_check_successful = 0), 0) AS failed
       FROM starlink_planes
       WHERE last_flight_check > 0 AND airline IN (${airlineSql})`
    )
    .get(param) as { tails: number; failed: number };
  return tails >= BLANK_SOURCE_MIN_TAILS && failed / tails >= BLANK_SOURCE_SHARE;
}

/**
 * A read of a listed tail that lists nothing ahead keeps its stored legs, since
 * one empty answer may be the vendor's blank: of 54 first empty reads after a
 * listing (18-21 Dec 2026), the next read listed flights again 22 times. A
 * second failed read in a row, its legs older than the hold, ends them: they
 * are the plane's old day. When United moves a flight to a plane we don't
 * follow, no newer row ever replaces the old plane's, and its leg answered
 * "yes" for the flight on every surface: N37551 read empty for 54 hours from
 * 19 Dec 2026 while its UA1518 flew on N57466, a Viasat plane, by united.com.
 * A read that lists anything rewrites the tail whole (updateFlights); this is
 * the empty read's turn. Call it before updateLastFlightCheck counts this
 * read, and not while scheduleSourceBlank. Returns how many legs came off.
 */
export function dropUnconfirmedSchedule(db: Database, tailNumber: string, now = unixNow()): number {
  const failedBefore =
    (
      db
        .query(
          "SELECT MAX(COALESCE(consecutive_failures, 0)) AS n FROM starlink_planes WHERE TailNumber = ?"
        )
        .get(tailNumber) as { n: number | null } | null
    )?.n ?? 0;
  if (failedBefore < 1) return 0;
  const readBy = now - UNCONFIRMED_SCHEDULE_HOLD_SEC;
  return db.transaction(() => {
    const dropped = db
      .query(
        `SELECT id, flight_number, departure_airport, departure_time FROM upcoming_flights
         WHERE tail_number = ? AND departure_time > ? AND last_updated <= ?`
      )
      .all(tailNumber, now, readBy) as Array<{
      id: number;
      flight_number: string;
      departure_airport: string;
      departure_time: number;
    }>;
    if (dropped.length === 0) return 0;
    noteAssignmentWrites(
      db,
      dropped.map((f) => ({
        flight_number: f.flight_number,
        dep_date: departureLocalDate(f.departure_airport, f.departure_time),
      }))
    );
    db.query(`DELETE FROM upcoming_flights WHERE id IN (${placeholders(dropped)})`).run(
      ...dropped.map((f) => f.id)
    );
    withdrawTailLegsAhead(db, tailNumber, readBy, now);
    return dropped.length;
  })();
}

// Archive departed flights into departure_log before they're deleted from
// upcoming_flights. NOT-EXISTS dedupe guards against double-logging on the
// per-tail path; the global call (no tailNumber) lets airlines whose tails
// rarely have near-term flights (AS regional, QR long-haul) archive promptly,
// and is the only one that trims: the per-tail call runs on every refresh.
export function archivePastDepartures(db: Database, now = unixNow(), tailNumber?: string): number {
  const params: (string | number)[] = [now];
  if (tailNumber) params.push(tailNumber);
  const changes = db
    .query(
      `INSERT INTO departure_log (tail_number, airport, departed_at, airline)
       SELECT tail_number, departure_airport, departure_time, airline
       FROM upcoming_flights uf
       WHERE departure_time < ?${tailNumber ? " AND tail_number = ?" : ""}
         AND NOT EXISTS (
           SELECT 1 FROM departure_log dl
           WHERE dl.tail_number = uf.tail_number AND dl.departed_at = uf.departure_time
         )`
    )
    .run(...params).changes;
  // The 30-day trim runs on the full sweep only: a DELETE takes the WAL write
  // lock, so it stays off the read path and off every per-tail refresh.
  if (!tailNumber) {
    db.query("DELETE FROM departure_log WHERE departed_at < ?").run(now - TRAILING_WINDOW_SEC);
    db.query("DELETE FROM overlap_held_legs WHERE departure_time < ?").run(
      now - TRAILING_WINDOW_SEC
    );
    pruneAssignmentLog(db, now);
  }
  return changes;
}

export function getUpcomingFlights(
  db: Database,
  tailNumber?: string,
  airline?: AirlineFilter
): Flight[] {
  const now = unixNow();

  let sql = "SELECT * FROM upcoming_flights WHERE departure_time > ?";
  const params: (string | number)[] = [now];
  if (tailNumber) {
    sql += " AND tail_number = ?";
    params.push(tailNumber);
  }
  const q = withAirline(sql, airline, "", params);
  return db.query(`${q.sql} ORDER BY departure_time ASC`).all(...q.params) as Flight[];
}

/**
 * When the flight updater last wrote this airline's schedule, as epoch
 * seconds; null while it holds no flights. The freshness gauge's
 * flight_updater anchor reads the same column (scripts/data-freshness.ts).
 * It is the newest plane's write: every other plane's flights are older.
 */
export function getNewestScheduleWrite(db: Database, airline: string): number | null {
  const row = db
    .query(
      `SELECT MAX(last_updated) AS ts FROM upcoming_flights WHERE airline = ? AND ${scheduleReadRow()}`
    )
    .get(airline) as { ts: number | null } | null;
  return row?.ts && row.ts > 0 ? row.ts : null;
}

export type FlightAssignmentRow = Flight & {
  aircraft_type: string;
  OperatedBy: string;
  fleet: string;
  verified_wifi: string | null;
  /** 1 when united_fleet has settled the tail 'negative' — see sql/equipped.ts. */
  settled_negative: number;
  /** united_fleet.verified_wifi for settled-negative tails (names the actual provider). */
  settled_wifi: string | null;
  /** When the tail was counted on its first Starlink read, while that count
   * waits for the next read (database/first-read.ts); null otherwise. */
  first_read_counted_at?: number | null;
  /** Since when the community sheet lists an unverified plane (listedSinceSql). */
  listed_since?: number | null;
} & Partial<ShopExitColumns>;

/**
 * Check-flight assignments lookup (REST + MCP via check-flight-core). No
 * verified_wifi filter — the core classifies rows into confidence tiers —
 * and ordered by last_updated DESC (for swap dedup). `settled_negative`
 * mirrors equippedSql's NOT EXISTS clause (the canonical negative-settle
 * rule) so callers don't re-derive it per row; the LEFT JOIN can't fan out
 * because united_fleet.tail_number is UNIQUE. An unobserved listing held by a
 * hangar note (evidence "in_mod") is left out like an unlisted tail: the core
 * reads every row it gets with no verdict as listed.
 */
export function getFlightAssignments(
  db: Database,
  flightNumberVariants: string[],
  startOfDay: number,
  endOfDay: number,
  airline?: AirlineFilter
): FlightAssignmentRow[] {
  const ph = placeholders(flightNumberVariants);
  const q = withAirline(
    `SELECT uf.*, sp.Aircraft as aircraft_type, sp.OperatedBy, sp.fleet, sp.verified_wifi,
       CASE WHEN _neg.tail_number IS NOT NULL THEN 1 ELSE 0 END as settled_negative,
       _neg.verified_wifi as settled_wifi,
       ${firstReadStampSql("sp")} AS first_read_counted_at,
       ${listedSinceSql("sp")} AS listed_since,
       ${shopExitColumnsSql("sp")}
     FROM upcoming_flights uf
     INNER JOIN starlink_planes sp ON uf.tail_number = sp.TailNumber
     ${settledNegativeJoin("_neg", "sp.TailNumber", "sp.airline")}
     WHERE uf.flight_number IN (${ph})
       AND uf.departure_time >= ? AND uf.departure_time < ?
       AND ${notModHeldSql("sp", "_neg")}`,
    airline,
    "uf",
    [...flightNumberVariants, startOfDay, endOfDay]
  );
  return db
    .query(`${q.sql} ORDER BY uf.last_updated DESC`)
    .all(...q.params) as FlightAssignmentRow[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Predictor / route-graph readers (scoped by airline; consumed via ScopedReader)
// ─────────────────────────────────────────────────────────────────────────────

export interface VerificationObservation {
  flight_number: string;
  tail_number: string;
  has_starlink: number;
  checked_at: number;
}

// A clean observation: the check reached the vendor (error IS NULL), parsed a
// verdict, and saw a real provider string. has_starlink=0 with an empty
// wifi_provider is a scrape that missed the wifi section, not a negative.
// Shared by the predictor (here), computeWifiConsensus, and the precision
// harness so training, settling, and scoring all see the same population.
// Columns are unqualified — embed only where the enclosing FROM scope is the
// verification log itself (single table, correlated subqueries included).
export const CLEAN_OBSERVATION_WHERE = `error IS NULL AND has_starlink IS NOT NULL
    AND wifi_provider IS NOT NULL AND wifi_provider <> ''`;

/**
 * A read of another provider made before the service start of a subfleet its
 * airline announced with Starlink, on a tail of the subfleet's type that the
 * sheet lists in it (announced-subfleets.ts): it read the jet before its fit,
 * so once the subfleet flies no consensus counts it. "0" until one does. `log`
 * names the verification log in the enclosing FROM. The flight predictor
 * still reads such a read: it says truly which plane a flight had that day.
 */
function preServiceReadSql(
  nowSec: number,
  log = "starlink_verification_log"
): { sql: string; params: SqlParam[] } {
  const subfleets = subfleetsInService(nowSec);
  if (subfleets.length === 0) return { sql: "0", params: [] };
  const type = tailAircraftTypeSql(`${log}.tail_number`, `${log}.airline`);
  const each = subfleets.map(
    (s) => `(${log}.airline = ? AND ${log}.checked_at < ? AND EXISTS (
      SELECT 1 FROM starlink_planes ps WHERE ps.TailNumber = ${log}.tail_number
        AND ps.airline = ${log}.airline AND ps.sheet_subfleet = ?
        AND ${FAMILY_SQL[s.family](type)}))`
  );
  return {
    sql: `(${log}.has_starlink = 0 AND (${each.join(" OR ")}))`,
    params: subfleets.flatMap((s) => [s.airline, serviceFromSec(s), s.code]),
  };
}

/** A check a tail's page counts: clean, and confirmed to be this plane. The
 * /fleet squares read the same checks, so a square and the tail's page never
 * disagree on whether the plane was checked. */
export const TAIL_CHECK_WHERE = `tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}`;

// Sources derive from each scoped airline's verifier backend, so a non-UA
// consumer reads its own verifier's rows instead of silently getting none.
function verifierSources(airline: AirlineFilter): string[] {
  const codes = airlineCodes(airline);
  return [
    ...new Set(
      codes.filter((c) => AIRLINES[c]?.verifierBackend).map((c) => verifierSourceTag(AIRLINES[c]))
    ),
  ];
}

export function getVerificationObservations(
  db: Database,
  airline?: AirlineFilter
): VerificationObservation[] {
  const sources = verifierSources(airline);
  if (sources.length === 0) return [];
  const q = withAirline(
    `SELECT flight_number, tail_number, has_starlink, checked_at
     FROM starlink_verification_log
     WHERE flight_number IS NOT NULL AND source IN (${placeholders(sources)})
       AND ${CLEAN_OBSERVATION_WHERE}`,
    airline,
    "",
    sources
  );
  return db.query(q.sql).all(...q.params) as VerificationObservation[];
}

export interface RouteFlightRow {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  route_obs: number;
}

/** Leaves out the flights that the one airline read doesn't sell, a regional
 * operator's own (SKW644): no answer for a trip may offer one. */
function sold<R extends { flight_number: string }>(rows: R[], airline?: AirlineFilter): R[] {
  const codes = airlineCodes(airline);
  const cfg = codes.length === 1 ? AIRLINES[codes[0]] : undefined;
  return cfg ? rows.filter((r) => !isOperatorsOwnFlight(cfg, r.flight_number)) : rows;
}

export function getRouteFlights(
  db: Database,
  origin: string | null,
  destination: string | null,
  airline?: AirlineFilter
): RouteFlightRow[] {
  let sql = `SELECT flight_number, departure_airport, arrival_airport, COUNT(*) as route_obs
             FROM upcoming_flights WHERE 1=1`;
  const params: (string | number)[] = [];
  if (origin) {
    sql += " AND departure_airport = ?";
    params.push(origin);
  }
  if (destination) {
    sql += " AND arrival_airport = ?";
    params.push(destination);
  }
  const q = withAirline(sql, airline, "", params);
  const rows = db
    .query(
      `${q.sql} GROUP BY flight_number, departure_airport, arrival_airport ORDER BY route_obs DESC`
    )
    .all(...q.params) as RouteFlightRow[];
  return sold(rows, airline);
}

export interface RouteGraphEdge {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  obs: number;
  avg_duration_sec: number;
  /** The newest scheduled departure (unix): its local clock is the flight's usual time. */
  departure_time: number | null;
}

export function getRouteGraphEdges(db: Database, airline?: AirlineFilter): RouteGraphEdge[] {
  const q = withAirline(
    `SELECT flight_number, departure_airport, arrival_airport,
            COUNT(*) as obs, AVG(arrival_time - departure_time) as avg_duration_sec,
            MAX(departure_time) as departure_time
     FROM upcoming_flights WHERE 1=1`,
    airline
  );
  const rows = db
    .query(`${q.sql} GROUP BY flight_number, departure_airport, arrival_airport`)
    .all(...q.params) as RouteGraphEdge[];
  return sold(rows, airline);
}

export interface RouteGraphSighting {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  /** Departure-local date of one logged departure. */
  dep_date: string;
}

/**
 * Each local day a flight was logged on a pair (flight_assignment_log: a week
 * back, about two days ahead). The planner's times come from upcoming_flights,
 * which holds one or two departures; these days say whether a time is a usual
 * one and name weekdays the flight runs. One missing here says nothing
 * (legWeekdays).
 */
export function getRouteGraphSightings(
  db: Database,
  airline?: AirlineFilter
): RouteGraphSighting[] {
  const q = withAirline(
    `SELECT flight_number, departure_airport, arrival_airport, dep_date
     FROM flight_assignment_log
     WHERE departure_time IS NOT NULL AND arrival_airport IS NOT NULL`,
    airline
  );
  return db
    .query(`${q.sql} GROUP BY flight_number, departure_airport, arrival_airport, dep_date`)
    .all(...q.params) as RouteGraphSighting[];
}

/**
 * Every ORIG-DEST pair the carrier flies. Only proves absence when a route
 * census exists — that's United's BTS T-100 only (bts_monthly_routes has no
 * airline column) — so any other scope, or an empty census, returns null.
 * upcoming_flights + the flight_routes lookup cache only ADD pairs on top,
 * the cache's one-off flights apart (withoutOneOffFlights).
 */
export function getServedRoutePairs(db: Database, airline?: AirlineFilter): Set<string> | null {
  const codes = airlineCodes(airline);
  if (codes.length !== 1 || codes[0] !== "UA") return null;

  // Last 12 ingested months: recent enough to keep seasonal routes, bounded
  // so the scan doesn't grow with every month bts-sync appends.
  const pairs = new Set<string>(
    (
      db
        .query(
          `SELECT DISTINCT origin || '-' || dest AS r FROM bts_monthly_routes
           WHERE month IN (SELECT DISTINCT month FROM bts_monthly_routes ORDER BY month DESC LIMIT 12)`
        )
        .all() as { r: string }[]
    ).map((row) => row.r)
  );
  if (pairs.size === 0) return null;

  const uf = withAirline(
    "SELECT DISTINCT departure_airport || '-' || arrival_airport AS r FROM upcoming_flights WHERE 1=1",
    airline
  );
  for (const row of db.query(uf.sql).all(...uf.params) as { r: string }[]) pairs.add(row.r);

  // codes[0] is "UA" (guarded above) — resolved, never a default.
  const cfg = AIRLINES[codes[0]];
  if (cfg) {
    const glob = flightNumberGlob([cfg.iata, cfg.icao]);
    const rows = db
      .query(
        `SELECT flight_number, origin, destination, first_seen_at, last_seen_at FROM flight_routes
         WHERE ${glob.clause}`
      )
      .all(...glob.params) as Array<{
      flight_number: string;
      origin: string;
      destination: string;
      first_seen_at: number;
      last_seen_at: number;
    }>;
    const uncounted = new Map<string, typeof rows>();
    for (const row of rows) {
      const pair = `${row.origin}-${row.destination}`;
      if (pairs.has(pair)) continue;
      const list = uncounted.get(pair);
      if (list) list.push(row);
      else uncounted.set(pair, [row]);
    }
    for (const [pair, list] of uncounted) {
      const [{ origin, destination }] = list;
      if (withoutOneOffFlights(db, cfg.code, origin, destination, list).length > 0) pairs.add(pair);
    }
  }
  return pairs;
}

/** A schedule row whose listed tail is not under a mod hold while still
 * unverified, nor our own fit-line listing past its count
 * (heldBackListingSql); getFlightAssignments drops the rest, so they never
 * answer. */
function notModHeldSql(sp: string, neg: string): string {
  return `NOT ${heldBackListingSql(sp, neg)}`;
}

export interface StarlinkEdgeRow {
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  last_updated: number;
  fleet: string;
  aircraft_type: string | null;
  /** The evidence columns rowEvidence reads, as getFlightAssignments returns them. */
  verified_wifi: string | null;
  settled_negative: number;
  shop_exit: number;
}

/** Every schedule row on a listed tail, the rows getFlightAssignments reads,
 * so a caller can keep each departure's newest row (newestPerDeparture) before
 * asking rowEvidence whether it is verified: an older row on a verified tail
 * is a swap. In a fixed order, since the first row wins a tie.
 * A plane's evidence takes a dozen look-ups and it flies some ten rows, so the
 * planes are read once each and put beside their rows here. */
export function getStarlinkEdgeRows(db: Database, airline?: AirlineFilter): StarlinkEdgeRow[] {
  const planes = new Map<string, Omit<PlaneEvidence, "tail">[]>();
  for (const { tail, ...plane } of db
    .query(
      `SELECT sp.TailNumber AS tail, sp.fleet, sp.Aircraft AS aircraft_type, sp.verified_wifi,
         CASE WHEN _neg.tail_number IS NOT NULL THEN 1 ELSE 0 END AS settled_negative,
         CASE WHEN ${shopExitOnlySql("sp")} THEN 1 ELSE 0 END AS shop_exit
       FROM starlink_planes sp
       ${settledNegativeJoin("_neg", "sp.TailNumber", "sp.airline")}
       WHERE ${notModHeldSql("sp", "_neg")}
       ORDER BY sp.id`
    )
    .all() as PlaneEvidence[]) {
    const held = planes.get(tail);
    if (held) held.push(plane);
    else planes.set(tail, [plane]);
  }
  const q = withAirline(
    `SELECT tail_number, flight_number, departure_airport, arrival_airport, departure_time,
       last_updated
     FROM upcoming_flights WHERE departure_time IS NOT NULL`,
    airline
  );
  const rows = db.query(`${q.sql} ORDER BY airline, flight_number, id`).all(...q.params) as (Omit<
    StarlinkEdgeRow,
    keyof PlaneEvidence
  > & { tail_number: string })[];
  return rows.flatMap(({ tail_number, ...row }) =>
    (planes.get(tail_number) ?? []).map((plane) => ({ ...row, ...plane }))
  );
}

/** A listed plane and the evidence columns its schedule rows carry. */
type PlaneEvidence = { tail: string } & Pick<
  StarlinkEdgeRow,
  "fleet" | "aircraft_type" | "verified_wifi" | "settled_negative" | "shop_exit"
>;

export interface SubfleetPenetration {
  equipped: number;
  total: number;
  pct: number;
}

/**
 * Unbiased per-subfleet Starlink install rate from the FULL fleet roster
 * (united_fleet), not from any Starlink-biased observation table. Numerator
 * is the same starlink_planes count getHubStats() uses (united_fleet's
 * starlink_status lags during reconcile cycles), so the route-compare
 * percentages and the hub cards directly above them can never disagree.
 */
export function getSubfleetPenetration(
  db: Database,
  airline: string
): Map<string, SubfleetPenetration> {
  const sums = countRoster(programmeRoster(db, airline), (t) => t.fleet);
  const out = new Map<string, SubfleetPenetration>();
  for (const [fleet, r] of sums) {
    out.set(fleet, {
      equipped: r.equipped,
      total: r.total,
      pct: r.total > 0 ? r.equipped / r.total : 0,
    });
  }
  return out;
}

/** True if the airline serves both airports — gates a type rule's no to the
 * airline's network (its yes needs the pair itself seen flown). Checks flight_routes (the
 * historical cache, populated by any lookup) in addition to upcoming_flights
 * (Starlink-only, ~48h) so coverage is symmetric across carriers. */
export function airlineServesAirports(
  db: Database,
  airline: string,
  prefixes: readonly string[],
  ...airports: string[]
): boolean {
  const glob = flightNumberGlob(prefixes);
  for (const ap of airports) {
    const row =
      db
        .query(
          `SELECT 1 FROM upcoming_flights
           WHERE airline = ? AND (departure_airport = ? OR arrival_airport = ?) LIMIT 1`
        )
        .get(airline, ap, ap) ??
      (glob.clause
        ? db
            .query(
              `SELECT 1 FROM flight_routes
               WHERE (origin = ? OR destination = ?) AND (${glob.clause}) LIMIT 1`
            )
            .get(ap, ap, ...glob.params)
        : undefined);
    if (!row) return false;
  }
  return true;
}

/**
 * Every airport the airline has flights on record to or from: the list form
 * of airlineServesAirports, over the same two tables.
 */
export function airlineServedAirports(
  db: Database,
  airline: string,
  prefixes: readonly string[]
): string[] {
  const glob = flightNumberGlob(prefixes);
  const routes = glob.clause
    ? `UNION SELECT origin FROM flight_routes WHERE ${glob.clause}
       UNION SELECT destination FROM flight_routes WHERE ${glob.clause}`
    : "";
  const rows = db
    .query(
      `SELECT departure_airport AS airport FROM upcoming_flights WHERE airline = ?
       UNION SELECT arrival_airport FROM upcoming_flights WHERE airline = ?
       ${routes}`
    )
    .all(airline, airline, ...(glob.clause ? [...glob.params, ...glob.params] : [])) as {
    airport: string | null;
  }[];
  return rows.flatMap((r) => (r.airport ? [r.airport] : []));
}

export interface DirectRouteEdge {
  flight_number: string;
  dur_sec: number;
}

export function getDirectRouteEdge(
  db: Database,
  origin: string,
  destination: string,
  airline?: AirlineFilter
): DirectRouteEdge | null {
  const q = withAirline(
    `SELECT flight_number, AVG(arrival_time - departure_time) as dur_sec
     FROM upcoming_flights
     WHERE departure_airport = ? AND arrival_airport = ?`,
    airline,
    "",
    [origin, destination]
  );
  const rows = db.query(`${q.sql} GROUP BY flight_number`).all(...q.params) as DirectRouteEdge[];
  return sold(rows, airline)[0] ?? null;
}

export interface RouteEntryRow {
  origin: string;
  destination: string;
  duration_sec: number | null;
  /** When the cache first and last held the leg for the number. */
  first_seen_at: number;
  last_seen_at: number;
}

/** flight_routes cache lookup (last_seen_at > freshAfter). flight_routes is airline-agnostic (PK includes IATA prefix). */
export function getCachedFlightRoutes(
  db: Database,
  flightNumber: string,
  freshAfter: number
): RouteEntryRow[] {
  return db
    .query(
      `SELECT origin, destination, duration_sec, first_seen_at, last_seen_at FROM flight_routes
       WHERE flight_number = ? AND last_seen_at > ? ORDER BY seen_count DESC`
    )
    .all(flightNumber, freshAfter) as RouteEntryRow[];
}

/** Best-effort upsert into flight_routes cache. Readonly-safe (swallows write errors). */
export function cacheFlightRoute(
  db: Database,
  flightNumber: string,
  origin: string,
  destination: string,
  durationSec: number | null,
  now = unixNow()
): void {
  // flight_routes feeds the sitemap and route-page links, and this cache is
  // written from caller-supplied lookup input (MCP/API), so an unvalidated
  // write lets an arbitrary string mint a permalink the router will 404.
  // Logged because nothing prunes this table: a predicate that started
  // rejecting a legitimate callsign form would degrade one carrier's route
  // coverage over months with no other symptom.
  if (!CACHEABLE_FLIGHT_NUMBER.test(flightNumber)) {
    debug(`cacheFlightRoute: rejected non-cacheable flight number "${flightNumber}"`);
    return;
  }
  try {
    db.query(`
      INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
      VALUES (?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT (flight_number, origin, destination) DO UPDATE SET
        duration_sec = COALESCE(excluded.duration_sec, duration_sec),
        last_seen_at = excluded.last_seen_at,
        seen_count = seen_count + 1
    `).run(flightNumber, origin, destination, durationSec, now, now);
  } catch {
    // readonly DB (tests/snapshots) — skip persist
  }
}

/** L3 fallback for route lookup: distinct routes for these flight-number variants in our own snapshot. */
export function getRoutesForFlightVariants(
  db: Database,
  variants: string[],
  airline?: AirlineFilter
): { departure_airport: string; arrival_airport: string; dur_sec: number }[] {
  const ph = placeholders(variants);
  const q = withAirline(
    `SELECT DISTINCT departure_airport, arrival_airport,
            AVG(arrival_time - departure_time) as dur_sec
     FROM upcoming_flights WHERE flight_number IN (${ph})`,
    airline,
    "",
    [...variants]
  );
  return db
    .query(`${q.sql} GROUP BY departure_airport, arrival_airport LIMIT 3`)
    .all(...q.params) as { departure_airport: string; arrival_airport: string; dur_sec: number }[];
}

export interface SitemapFlight {
  flight_number: string;
  /** Latest data touch (unix sec); 0 when unknown. Ages entries out, never a lastmod:
   * every schedule refresh moves it. */
  last_touched: number;
  /** When the page's answer last changed (unix sec): the newest recorded
   * change of its answer key (flight-answers.ts) or the newest route first
   * seen on it; 0 when unknown — emit no <lastmod> rather than lie. */
  changed_at: number;
}

/**
 * When each flight number's (or pair's) assignments last changed: the newest
 * flight_assignment_log row first seen. A refresh that re-sees the same plane
 * on the same departure moves only last_seen, so this moves when a departure
 * or a swap appears, which is when the page's answer can change.
 */
function assignmentFirstSeen(
  db: Database,
  airline: string,
  key: (r: { flight_number: string; airline: string; o: string; d: string | null }) =>
    | string
    | null,
  nowSec: number
): Map<string, number> {
  const scope = slotScope(airline, true);
  const rows = db
    .query(
      `SELECT uf.flight_number, uf.airline, uf.departure_airport AS o, uf.arrival_airport AS d,
              MAX(uf.first_seen) AS t
       FROM flight_assignment_log uf
       WHERE ${scope.sql} AND uf.first_seen <= ?
       GROUP BY uf.flight_number, uf.airline, uf.departure_airport, uf.arrival_airport`
    )
    .all(...scope.params, nowSec) as Array<{
    flight_number: string;
    airline: string;
    o: string;
    d: string | null;
    t: number;
  }>;
  const out = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (k) out.set(k, Math.max(out.get(k) ?? 0, r.t));
  }
  return out;
}

/**
 * Minimum accumulated flight_routes.seen_count before a flight number that is
 * NOT also in the live upcoming_flights window earns a sitemap slot. One-off
 * API/MCP cache writes used to mint thousands of thin /check-flight/{fn} URLs
 * (United sitemap ~4.5k check-flight locs, 29 GSC warnings). Pages still
 * serve via flightNumberHasData; we only stop advertising the long tail.
 */
const SITEMAP_FLIGHT_MIN_SEEN = 3;

/**
 * Minimum SUM(seen_count) across a directed airport pair (or presence in the
 * live upcoming window) before /route-planner/{o}/{d} is advertised. Keeps
 * valuable indexable routes while dropping sparse parameterized planner URLs
 * (United ~2.2k route-planner locs at 0.27% CTR on the tool itself).
 */
const SITEMAP_ROUTE_MIN_SEEN = 5;

/**
 * Flight numbers with real data behind /check-flight/{fn} worth advertising —
 * every flight in the live schedule window, plus accumulated flight_routes
 * rows that clear SITEMAP_FLIGHT_MIN_SEEN. flight_routes is matched by
 * marketing IATA only: operating prefixes (OO/SKW…) fly for multiple carriers
 * and the table has no airline column to disambiguate.
 */
export function getSitemapFlights(db: Database, airline: AirlineCode): SitemapFlight[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const nowSec = unixNow();
  const marketing = canonicalPermalinkFor(cfg);
  const latest = new Map<string, number>();
  const touch = (raw: string, t: number | null) => {
    // Zero-padded spellings collapse onto the canonical permalink (HA0011 →
    // /check-flight/HA11); the padded URL 301s there.
    const fn = permalinkFlightNumber(cfg, raw);
    if (!marketing.test(fn)) return;
    // Future timestamps are corrupt rows — treat as unknown, keep the page.
    const sane = t && t <= nowSec ? t : 0;
    latest.set(fn, Math.max(latest.get(fn) ?? 0, sane));
  };
  const upcoming = db
    .query(
      `SELECT flight_number, MAX(last_updated) AS t FROM upcoming_flights
       WHERE airline = ? AND flight_number IS NOT NULL GROUP BY flight_number`
    )
    .all(airline) as { flight_number: string; t: number | null }[];
  for (const r of upcoming) touch(r.flight_number, r.t);
  const inUpcoming = new Set(latest.keys());
  const cached = db
    .query(
      `SELECT flight_number, MAX(last_seen_at) AS t, MAX(first_seen_at) AS first,
              SUM(seen_count) AS seen
       FROM flight_routes
       WHERE flight_number GLOB ? GROUP BY flight_number`
    )
    .all(prefixGlob(cfg.iata)) as {
    flight_number: string;
    t: number | null;
    first: number | null;
    seen: number | null;
  }[];
  const routeFirstSeen = new Map<string, number>();
  for (const r of cached) {
    const fn = permalinkFlightNumber(cfg, r.flight_number);
    if (!marketing.test(fn)) continue;
    if (r.first && r.first <= nowSec) {
      routeFirstSeen.set(fn, Math.max(routeFirstSeen.get(fn) ?? 0, r.first));
    }
    if (inUpcoming.has(fn) || (r.seen ?? 0) >= SITEMAP_FLIGHT_MIN_SEEN) {
      touch(r.flight_number, r.t);
    }
  }
  // Not the assignment log: it gains a row for every departure, so its
  // newest first_seen moved nearly every flight's date every day.
  const answered = flightAnswerChanges(db, airline);
  const pastOnly = (t: number | undefined) => (t && t <= nowSec ? t : 0);
  const cutoff = sitemapStaleCutoff(db, airline);
  return [...latest]
    .filter(([fn, t]) => inUpcoming.has(fn) || !isSitemapStale(t, cutoff))
    .map(([flight_number, last_touched]) => ({
      flight_number,
      last_touched,
      changed_at: Math.max(
        pastOnly(answered.get(flight_number)),
        routeFirstSeen.get(flight_number) ?? 0
      ),
    }))
    .sort((a, b) => a.flight_number.localeCompare(b.flight_number, undefined, { numeric: true }));
}

/**
 * Single-flight form of the getSitemapFlights data test: rows in
 * upcoming_flights (airline-scoped) or flight_routes back /check-flight/{fn}.
 * Pages and sitemap must agree on which permalinks exist — anything else is an
 * unbounded thin-page space, so no-data flight numbers 404.
 */
export function flightNumberHasData(
  db: Database,
  variants: string[],
  airline?: AirlineFilter
): boolean {
  const ph = placeholders(variants);
  const q = withAirline(
    `SELECT 1 FROM upcoming_flights WHERE flight_number IN (${ph})`,
    airline,
    "",
    [...variants]
  );
  if (db.query(`${q.sql} LIMIT 1`).get(...q.params)) return true;
  const scoped = corroboratedRouteFilter(variants, airline);
  return Boolean(
    db
      .query(
        `SELECT 1 FROM flight_routes fr
         WHERE fr.flight_number IN (${ph}) AND ${scoped.clause} LIMIT 1`
      )
      .get(...variants, ...scoped.params)
  );
}

/**
 * flight_routes has no airline column, and operating prefixes are shared:
 * SkyWest flies OO3371 for Alaska and OO5371 for United under one callsign
 * space, so UA3371's variant list (UA/OO/SKW…) matched Alaska's STS-PDX and
 * titled the United permalink with it. A tenant-prefixed row always counts;
 * an operating-prefix row counts only when no other airline's schedule claims
 * that number and this airline's own data corroborates it — the number is on
 * the tenant's schedule, or the same number flies the same pair under the
 * tenant prefix or schedule. Corroboration is per number, not per pair: "UA
 * flies SFO-SNA on some number" would still admit Alaska's OO3492 SFO-SNA.
 * Applied in SQL so dropped rows never reach SUM(seen_count).
 */
export function corroboratedRouteFilter(
  variants: string[],
  airline: AirlineFilter,
  alias = "fr"
): { clause: string; params: string[] } {
  const cfgs = airlineCodes(airline)
    .map((c) => AIRLINES[c])
    .filter((c): c is AirlineConfig => Boolean(c));
  if (cfgs.length === 0) return { clause: "1=0", params: [] };
  const tenants = cfgs.map((c) => c.code);
  const inTenants = placeholders(tenants);
  const marketingRe = new RegExp(`^(${cfgs.map((c) => c.iata).join("|")})\\d+$`);
  const marketingVariants = variants.filter((v) => marketingRe.test(v));
  const inVariants = placeholders(variants);
  const fn = `${alias}.flight_number`;
  const sameNumberMarketing = marketingVariants.length
    ? `OR EXISTS (SELECT 1 FROM flight_routes m
         WHERE m.flight_number IN (${placeholders(marketingVariants)})
           AND m.origin = ${alias}.origin AND m.destination = ${alias}.destination)`
    : "";
  const clause = `(
    ${cfgs.map(() => `${fn} GLOB ?`).join(" OR ")}
    OR (
      NOT EXISTS (SELECT 1 FROM upcoming_flights x
        WHERE x.flight_number = ${fn} AND x.airline NOT IN (${inTenants}))
      AND (
        EXISTS (SELECT 1 FROM upcoming_flights y
          WHERE y.flight_number = ${fn} AND y.airline IN (${inTenants}))
        OR EXISTS (SELECT 1 FROM upcoming_flights y
          WHERE y.flight_number IN (${inVariants}) AND y.airline IN (${inTenants})
            AND y.departure_airport = ${alias}.origin AND y.arrival_airport = ${alias}.destination)
        ${sameNumberMarketing}
      )
    )
  )`;
  return {
    clause,
    params: [
      ...cfgs.map((c) => prefixGlob(c.iata)),
      ...tenants,
      ...tenants,
      ...variants,
      ...tenants,
      ...marketingVariants,
    ],
  };
}

export interface PopularFlight {
  flight_number: string;
  /** Most-seen leg, for qualified anchor text; null when no clean IATA pair is recorded. */
  origin: string | null;
  destination: string | null;
  /** Accumulated observations across all legs (flight_routes.seen_count). */
  times: number;
}

// Per-database so a synthetic test DB can never serve its ranking to the
// snapshot (or to prod). The block is a ranking over every recorded route for
// the airline plus a GROUP BY of the live window — cheap once, but it renders
// on /, /check-flight, /routes and every ungated permalink, none of which are
// edge-cacheable (SECURITY_HEADERS.html is `private, no-store`), so without
// this every one of those requests paid the whole aggregation. The ranking
// moves on the order of days; minutes of staleness are invisible.
const popularFlightsCache = new WeakMap<
  Database,
  Map<string, { data: PopularFlight[]; at: number }>
>();
const POPULAR_FLIGHTS_TTL_MS = 10 * 60_000;

/**
 * Most-observed marketing flight numbers for one airline — the source for the
 * server-rendered "popular flights" blocks that give the /check-flight/{fn}
 * corpus crawlable inlinks. Same two populations as getSitemapFlights /
 * flightNumberHasData (accumulated flight_routes + live upcoming_flights), so
 * every link serves; ranked by accumulated seen_count, which keeps the anchors
 * stable from crawl to crawl instead of churning with the 48h schedule window.
 * Memoized per (database, airline, limit) — see popularFlightsCache.
 */
export function getPopularFlights(db: Database, airline: AirlineCode, limit = 12): PopularFlight[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  let perDb = popularFlightsCache.get(db);
  if (!perDb) {
    perDb = new Map();
    popularFlightsCache.set(db, perDb);
  }
  const key = `${airline}:${limit}`;
  const now = Date.now();
  const hit = perDb.get(key);
  if (hit && now - hit.at < POPULAR_FLIGHTS_TTL_MS) return hit.data;
  const data = computePopularFlights(db, cfg, limit);
  perDb.set(key, { data, at: now });
  return data;
}

/** getPopularFlights' entry rebuilt if missing or expiring within `withinMs`
 * (warmFleetPageData's rule). Says whether it did. */
export function warmPopularFlights(
  db: Database,
  airline: AirlineCode,
  withinMs: number,
  limit = 12
): boolean {
  const cfg = AIRLINES[airline];
  if (!cfg) return false;
  const key = `${airline}:${limit}`;
  const now = Date.now();
  const hit = popularFlightsCache.get(db)?.get(key);
  if (hit && now - hit.at < POPULAR_FLIGHTS_TTL_MS - withinMs) return false;
  const data = computePopularFlights(db, cfg, limit);
  let perDb = popularFlightsCache.get(db);
  if (!perDb) {
    perDb = new Map();
    popularFlightsCache.set(db, perDb);
  }
  perDb.set(key, { data, at: now });
  return true;
}

function computePopularFlights(db: Database, cfg: AirlineConfig, limit: number): PopularFlight[] {
  const marketing = new RegExp(`^${cfg.iata}\\d+$`);
  const cached = db
    .query(
      `SELECT flight_number, origin, destination, seen_count
       FROM flight_routes WHERE flight_number GLOB ?`
    )
    .all(prefixGlob(cfg.iata)) as {
    flight_number: string;
    origin: string;
    destination: string;
    seen_count: number;
  }[];
  const live = db
    .query(
      `SELECT flight_number, departure_airport AS origin, arrival_airport AS destination,
              COUNT(*) AS seen_count, SUM(departure_time > ?) AS ahead
       FROM upcoming_flights
       WHERE airline = ? AND flight_number IS NOT NULL
       GROUP BY flight_number, departure_airport, arrival_airport`
    )
    .all(unixNow(), cfg.code) as Array<(typeof cached)[number] & { ahead: number }>;
  // The route is the one the number is about to fly, most departures first:
  // numbers move to other routes, and the pair seen most of all time then named
  // one that the flight's own page doesn't show. That pair stands in where we
  // hold no departure ahead.
  const agg = new Map<
    string,
    {
      times: number;
      best: { origin: string; destination: string; times: number; ahead: number } | null;
    }
  >();
  for (const r of [...cached.map((c) => ({ ...c, ahead: 0 })), ...live]) {
    // Zero-padded spellings collapse onto the canonical permalink, same as
    // getSitemapFlights — the padded URL would 301.
    const fn = permalinkFlightNumber(cfg, r.flight_number);
    if (!marketing.test(fn)) continue;
    const cur = agg.get(fn) ?? { times: 0, best: null };
    cur.times += r.seen_count;
    if (
      isCleanAirportPair(r.origin, r.destination) &&
      (!cur.best ||
        r.ahead > cur.best.ahead ||
        (r.ahead === cur.best.ahead && r.seen_count > cur.best.times))
    ) {
      cur.best = {
        origin: r.origin,
        destination: r.destination,
        times: r.seen_count,
        ahead: r.ahead,
      };
    }
    agg.set(fn, cur);
  }
  return [...agg]
    .map(([flight_number, v]) => ({
      flight_number,
      origin: v.best?.origin ?? null,
      destination: v.best?.destination ?? null,
      times: v.times,
    }))
    .sort(
      (a, b) =>
        b.times - a.times ||
        a.flight_number.localeCompare(b.flight_number, undefined, { numeric: true })
    )
    .slice(0, limit);
}

export interface SitemapRoute {
  origin: string;
  destination: string;
  /** Newest data-touch across the pair; 0 when unknown. Orders, never a lastmod. */
  last_touched: number;
  /** When the pair's flight set last changed: the newest assignment logged on
   * it or the newest number first seen on it; 0 when unknown, so no lastmod. */
  changed_at: number;
}

/**
 * Directed route pairs worth advertising: exactly the pairs whose page
 * indexes, i.e. flown recently (routeIsRecent). A pair unseen for a week has an
 * empty board and goes noindex, so advertising it would contradict the page.
 *
 * Anchored on flight_routes as well as the live window: the window only covers
 * 48 hours, while the route cache and the assignment log span the board's
 * week. flight_routes is airline-agnostic (the PK carries the IATA prefix), so
 * scoping is a GLOB on flight_number — same trick getSitemapFlights uses.
 */
export function getSitemapRoutes(db: Database, airline: string): SitemapRoute[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const nowSec = unixNow();
  const anchor = getObservationAnchor(db, airline, nowSec);
  const recentCutoff = anchor - ROUTE_RECENT_SEC;
  const pairKey = (r: { o: string; d: string | null }) => (r.d ? `${r.o}-${r.d}` : null);
  const logged = assignmentFirstSeen(db, airline, pairKey, nowSec);
  const latest = new Map<string, number>();
  const touch = (origin: string, destination: string, t: number | null) => {
    if (!isCleanAirportPair(origin, destination)) return;
    if (!isHandPlacedAirportPair(origin, destination)) return;
    // A retired code's route (PBI-EWR) lives at its twin's address (DJT-EWR).
    if (isRetiredAirportCode(origin) || isRetiredAirportCode(destination)) return;
    // Future timestamps are corrupt rows — treat as unknown, keep the route.
    const sane = t && t <= nowSec ? t : 0;
    const key = `${origin}-${destination}`;
    latest.set(key, Math.max(latest.get(key) ?? 0, sane));
  };
  const upcoming = db
    .query(
      `SELECT departure_airport AS origin, arrival_airport AS destination,
              MAX(last_updated) AS t
       FROM upcoming_flights
       WHERE airline = ? AND departure_airport IS NOT NULL AND arrival_airport IS NOT NULL
       GROUP BY departure_airport, arrival_airport`
    )
    .all(airline) as { origin: string; destination: string; t: number | null }[];
  for (const r of upcoming) touch(r.origin, r.destination, r.t);
  const inUpcoming = new Set(latest.keys());
  const cached = db
    .query(
      `SELECT origin, destination, MAX(last_seen_at) AS t, MAX(first_seen_at) AS first,
              SUM(seen_count) AS seen
       FROM flight_routes
       WHERE flight_number GLOB ? GROUP BY origin, destination`
    )
    .all(prefixGlob(cfg.iata)) as {
    origin: string;
    destination: string;
    t: number | null;
    first: number | null;
    seen: number | null;
  }[];
  const routeFirstSeen = new Map<string, number>();
  for (const r of cached) {
    if (!isCleanAirportPair(r.origin, r.destination)) continue;
    const key = `${r.origin}-${r.destination}`;
    if (r.first && r.first <= nowSec) routeFirstSeen.set(key, r.first);
    // The log alone never adds a pair: it keeps a week, too little to ask a
    // crawler to come back for. Such a pair's page still serves its board
    // (routeHasData reads the log), and crawlers reach it by its links.
    const recent = logged.has(key) || (r.t ?? 0) >= recentCutoff;
    const enough = logged.has(key) || (r.seen ?? 0) >= SITEMAP_ROUTE_MIN_SEEN;
    if (inUpcoming.has(key) || (recent && enough)) touch(r.origin, r.destination, r.t);
  }
  return [...latest]
    .map(([key, last_touched]) => {
      const [origin, destination] = key.split("-");
      return {
        origin,
        destination,
        last_touched,
        changed_at: Math.max(logged.get(key) ?? 0, routeFirstSeen.get(key) ?? 0),
      };
    })
    .sort((a, b) => a.origin.localeCompare(b.origin) || a.destination.localeCompare(b.destination));
}

/**
 * Flight sitemap entries outside the live window drop out once this many days older
 * than the airline's newest observation. The page keeps serving 200 and
 * indexable — seasonal flights come back — the sitemap just stops asking
 * crawlers to spend budget on a flight nobody has seen since spring.
 */
export const SITEMAP_STALE_DAYS = 60;

/** Past this much silence (same anchor) a permalink says so on the page. */
export const PERMALINK_STALE_NOTE_DAYS = 30;

/**
 * Newest observation for the airline across the route cache and the schedule
 * window. Staleness is measured against this rather than the wall clock, so a
 * stalled ingest (or an old snapshot) ages nothing out; future timestamps are
 * corrupt rows and never set the anchor. 0 when the airline has no data.
 *
 * Read once per request, and for the present once until a write: it goes
 * through every route the airline has on record, and one route comparison asks
 * for it up to nine times.
 */
export function getObservationAnchor(db: Database, airline: string, now?: number): number {
  return requestMemo(db, `observationAnchor:${airline}:${now ?? ""}`, () =>
    now === undefined
      ? untilWrite(
          db,
          `observationAnchor:${airline}`,
          () => readObservationAnchor(db, airline, unixNow()),
          true
        )
      : readObservationAnchor(db, airline, now)
  );
}

function readObservationAnchor(db: Database, airline: string, now: number): number {
  const cfg = AIRLINES[airline];
  if (!cfg) return 0;
  // Most routes are the airline's own, so the table in its own order is four
  // times as fast to go through as each of them looked up by its number.
  const row = db
    .query(
      `SELECT MAX(
         COALESCE((SELECT MAX(last_seen_at) FROM flight_routes NOT INDEXED
                   WHERE last_seen_at <= ? AND flight_number GLOB ?), 0),
         COALESCE((SELECT MAX(last_updated) FROM upcoming_flights
                   WHERE airline = ? AND last_updated <= ?), 0)
       ) AS anchor`
    )
    .get(now, prefixGlob(cfg.iata), airline, now) as { anchor: number | null } | null;
  return row?.anchor ?? 0;
}

function sitemapStaleCutoff(db: Database, airline: string): number {
  const anchor = getObservationAnchor(db, airline);
  return anchor > 0 ? anchor - SITEMAP_STALE_DAYS * DAY_SEC : 0;
}

// last_touched 0 means unknown (see SitemapFlight), which is not evidence of staleness.
const isSitemapStale = (lastTouched: number, cutoff: number) =>
  cutoff > 0 && lastTouched > 0 && lastTouched < cutoff;

/**
 * Single-route form of the getSitemapRoutes data test. Pages and sitemap must
 * agree on which route URLs exist — /route-planner/{o}/{d} is otherwise an
 * unbounded thin-page space, so unknown pairs 404.
 */
export function routeHasData(
  db: Database,
  origin: string,
  destination: string,
  airline: string
): boolean {
  // Partner-operated rows count: the route page lists them (AS832 on Hawaiian metal).
  const scope = slotScope(airline, true);
  const live = db
    .query(
      `SELECT 1 FROM upcoming_flights uf
       WHERE ${scope.sql} AND uf.departure_airport = ? AND uf.arrival_airport = ? LIMIT 1`
    )
    .get(...scope.params, origin, destination);
  if (live) return true;
  const cfg = AIRLINES[airline];
  if (!cfg) return false;
  const cached = db
    .query(
      `SELECT 1 FROM flight_routes
       WHERE origin = ? AND destination = ? AND flight_number GLOB ? LIMIT 1`
    )
    .get(origin, destination, prefixGlob(cfg.iata));
  if (cached) return true;
  // The board lists the assignment log's legs too, so a pair only the log
  // holds has a board and gets its page. The schedule keeps only the planes
  // we list as Starlink, and the route cache only numbers someone looked up,
  // so a widebody route (UA837 SFO-NRT) was hopping to the planner's search.
  // The board's own rows decide: a marketed number, not a callsign, and no
  // future leg its plane was swapped off (the board drops those too).
  const marketed = canonicalPermalinkFor(cfg);
  const logged = db
    .query(
      `SELECT DISTINCT uf.flight_number, uf.airline FROM flight_assignment_log uf
       WHERE ${scope.sql} AND uf.departure_airport = ? AND uf.arrival_airport = ?
         AND uf.departure_time IS NOT NULL AND NOT (${SUPERSEDED_FUTURE_LEG})`
    )
    .all(...scope.params, origin, destination, unixNow()) as {
    flight_number: string;
    airline: string;
  }[];
  return logged.some((r) =>
    marketed.test(slotFlightKey(r.flight_number, r.airline) ?? r.flight_number)
  );
}

/**
 * Was this pair flown within the board's week (ROUTE_RECENT_DAYS)? A schedule
 * row, an assignment-log row, or a route-cache sighting that recent all count,
 * measured against the airline's newest observation so a stalled ingest ages
 * nothing. A pair that fails has an empty board, so its page goes noindex and
 * getSitemapRoutes, whose members all pass, leaves it out.
 */
export function routeIsRecent(
  db: Database,
  origin: string,
  destination: string,
  airline: string
): boolean {
  const cfg = AIRLINES[airline];
  if (!cfg) return false;
  const scope = slotScope(airline, true);
  for (const table of ["upcoming_flights", "flight_assignment_log"]) {
    const hit = db
      .query(
        `SELECT 1 FROM ${table} uf
         WHERE ${scope.sql} AND uf.departure_airport = ? AND uf.arrival_airport = ? LIMIT 1`
      )
      .get(...scope.params, origin, destination);
    if (hit) return true;
  }
  const row = db
    .query(
      `SELECT MAX(last_seen_at) AS t FROM flight_routes
       WHERE origin = ? AND destination = ? AND flight_number GLOB ?`
    )
    .get(origin, destination, prefixGlob(cfg.iata)) as { t: number | null } | null;
  return (row?.t ?? 0) >= getObservationAnchor(db, airline) - ROUTE_RECENT_SEC;
}

export interface RouteSummary {
  origin: string;
  destination: string;
  /** Marketing flight numbers observed on the pair, most-flown first. */
  flightNumbers: Array<{ flight_number: string; times: number; scheduled: number }>;
  /** Median-ish block time across observations, seconds. */
  durationSec: number | null;
  /** Departures on a Starlink-equipped tail in the live window. */
  equippedDepartures: number;
  /** All departures in the live window, equipped or not. */
  totalDepartures: number;
  windowLabel: string;
}

/** The flight-number half of a route summary. Split out because the flight
 * permalinks' sibling links need only this: the two windowed COUNT(DISTINCT …)
 * departure joins getRouteSummary also runs were computed and thrown away on
 * every render of the largest crawled URL family. */
export interface RouteFlightNumbers {
  flightNumbers: RouteSummary["flightNumbers"];
  durationSec: number | null;
}

/** `seenSince` (unix seconds) leaves out the numbers the route cache last saw on
 * the pair before then: it keeps one long after its airline moved it elsewhere. */
export function getRouteFlightNumbers(
  db: Database,
  origin: string,
  destination: string,
  airline: string,
  seenSince = 0
): RouteFlightNumbers {
  const cfg = AIRLINES[airline];
  const stored = cfg
    ? (db
        .query(
          `SELECT flight_number, seen_count AS times, duration_sec, first_seen_at, last_seen_at
           FROM flight_routes
           WHERE origin = ? AND destination = ? AND flight_number GLOB ?`
        )
        .all(origin, destination, prefixGlob(cfg.iata)) as Array<{
        flight_number: string;
        times: number;
        duration_sec: number | null;
        first_seen_at: number;
        last_seen_at: number;
      }>)
    : [];
  const cached = withoutOneOffFlights(db, airline, origin, destination, stored).filter(
    (r) => r.last_seen_at >= seenSince
  );
  // Partners included: AS832 on a Hawaiian A330 is stored on an HA row and is
  // still an Alaska departure on this pair, as departure slots count it.
  const scope = slotScope(airline, true);
  const scheduled = db
    .query(
      `SELECT uf.flight_number, uf.airline, COUNT(*) AS times,
              CAST(AVG(uf.arrival_time - uf.departure_time) AS INTEGER) AS duration_sec
       FROM upcoming_flights uf
       WHERE ${scope.sql} AND uf.departure_airport = ? AND uf.arrival_airport = ?
         AND uf.flight_number IS NOT NULL
       GROUP BY uf.flight_number, uf.airline`
    )
    .all(...scope.params, origin, destination) as Array<{
    flight_number: string;
    airline: string;
    times: number;
    duration_sec: number | null;
  }>;
  const live = sold(scheduled, airline);

  // Marketing numbers only, normalized the same way getSitemapFlights does.
  // upcoming_flights also carries operating-carrier numbers (SKW4726 for a
  // United Express leg); those have no /check-flight permalink, so rendering
  // them would put broken internal links on every affected route page.
  // Spellings merge before any sighting rule: HA0011 and HA11 seen once each
  // is one number seen twice.
  const marketing = cfg ? canonicalPermalinkFor(cfg) : null;
  const merged = new Map<
    string,
    { times: number; scheduled: number; durationSec: number | null }
  >();
  const add = (raw: string, times: number, scheduled: number, durationSec: number | null) => {
    if (!cfg || !marketing) return;
    const fn = permalinkFlightNumber(cfg, raw);
    if (!marketing.test(fn)) return;
    const prev = merged.get(fn);
    merged.set(fn, {
      times: (prev?.times ?? 0) + times,
      scheduled: Math.max(prev?.scheduled ?? 0, scheduled),
      durationSec: prev?.durationSec ?? durationSec,
    });
  };
  for (const r of cached) add(r.flight_number, r.times, 0, r.duration_sec);
  // A live row knows its airline, so an operator code takes the number the
  // row's airline sells (OO3015 on an Alaska row is AS3015), as slots do.
  for (const r of live) {
    add(slotFlightKey(r.flight_number, r.airline) ?? r.flight_number, r.times, 1, r.duration_sec);
  }
  const flightNumbers = [...merged]
    .filter(
      ([fn, v]) => v.scheduled === 1 || (cfg !== undefined && historyCorroborated(cfg, fn, v))
    )
    .map(([flight_number, { times, scheduled }]) => ({ flight_number, times, scheduled }))
    .sort((a, b) => b.scheduled - a.scheduled || b.times - a.times);

  const durations = [...cached, ...live]
    .map((r) => r.duration_sec)
    .filter((d): d is number => typeof d === "number" && d > 0)
    .sort((a, b) => a - b);
  const durationSec = durations.length ? durations[Math.floor(durations.length / 2)] : null;

  return { flightNumbers, durationSec };
}

// Regional jets top out near four and a half hours of block time; past this a
// regional-range number is a mis-attributed row.
const REGIONAL_MAX_BLOCK_SEC = 5.5 * 3600;
const REGIONAL_SUBFLEETS = new Set(["express", "horizon"]);
// 7000 and up is charter and positioning territory (UA8xxx, AS9xxx).
const CHARTER_RANGE_MIN = 7000;
// No scheduled passenger leg is shorter or longer than this.
const MIN_PLAUSIBLE_BLOCK_SEC = 15 * 60;
const MAX_PLAUSIBLE_BLOCK_SEC = 20 * 3600;

/**
 * Is a number seen only in route history trustworthy on this pair? One
 * sighting is how a lookup miss or a one-off charter enters the cache (219 of
 * 225 UA8xxx rows on file were seen once), so regional-range and charter-range
 * numbers need two. A mainline long-haul number is seen once because it flies
 * once a day and the cache caught it once (UA1 SFO-SIN, UA79 EWR-NRT), so one
 * sighting stands unless its block time is implausible. A regional-range
 * number on a transatlantic block time (UA3893 EWR-CDG, 7h40m) is a
 * mis-attributed row, whatever its count.
 */
export function historyCorroborated(
  cfg: AirlineConfig,
  flightNumber: string,
  seen: { times: number; durationSec: number | null }
): boolean {
  const regional = isRegionalNumber(cfg, flightNumber);
  const d = seen.durationSec;
  if (regional && d && d > REGIONAL_MAX_BLOCK_SEC) return false;
  if (seen.times >= 2) return true;
  const n = Number.parseInt(flightNumber.slice(cfg.iata.length), 10);
  if (regional || isPartnerNumber(flightNumber) || n >= CHARTER_RANGE_MIN) return false;
  return !d || (d >= MIN_PLAUSIBLE_BLOCK_SEC && d <= MAX_PLAUSIBLE_BLOCK_SEC);
}

function isRegionalNumber(cfg: AirlineConfig, flightNumber: string): boolean {
  const band = inferSubfleet(cfg, flightNumber);
  // A number of a partner's block in no band (Alaska's AS4618) is a short
  // domestic codeshare as often: one sighting vouches for it no more.
  return REGIONAL_SUBFLEETS.has(band) || (band === "unknown" && isPartnerNumber(flightNumber));
}

/** Everything a /route-planner/{origin}/{destination} page renders. */
export function getRouteSummary(
  db: Database,
  origin: string,
  destination: string,
  airline: string,
  nowSec = unixNow()
): RouteSummary {
  const { flightNumbers, durationSec } = getRouteFlightNumbers(db, origin, destination, airline);

  const slots = equippedWindow(airline, nowSec);
  const counts = db
    .query(
      `SELECT COALESCE(SUM(d.equipped), 0) AS equipped, COUNT(*) AS total FROM ${slots.sql} d
       WHERE d.departure_airport = ? AND d.arrival_airport = ?`
    )
    .get(...slots.params, origin, destination) as { equipped: number; total: number };
  const equippedDepartures = counts.equipped;
  const totalDepartures = counts.total;

  return {
    origin,
    destination,
    flightNumbers,
    durationSec,
    equippedDepartures,
    totalDepartures,
    windowLabel: `next ${DEPARTURE_WINDOW_HOURS} hours`,
  };
}

export interface FlightRoutePair {
  departure_airport: string;
  arrival_airport: string;
  /** Times we've seen this flight number on this leg (route cache + live window). */
  times: number;
  dur_sec: number | null;
  /** 1 when the leg appears in the live schedule window, 0 when it is only history. */
  scheduled: number;
  /** Newest evidence for this leg (unix seconds); null when the row carries no timestamp. */
  last_seen_at: number | null;
}

/** Grace period: a leg silent for less than this is not discounted at all.
 *
 * Sized against how last_seen_at is actually produced, which is NOT "whenever the
 * leg is on the schedule": cacheFlightRoute is reached only from updateFlights and
 * the MCP FR24 lookup, and every updateFlights caller iterates a Starlink-equipped
 * roster (flight-updater over starlink_planes, fleet-discovery's confirmed
 * branches). A leg re-stamps only when one of the ~33% of UA tails that carry
 * Starlink happens to be assigned to it inside the ~47h window (546/1651
 * fleet-wide, 202/1146 mainline, measured 2026-08-29).
 *
 * That per-day stamping rate varies by subfleet — mainline is the worst case at
 * 17.6%, express is far denser — so the grace period is sized off the worst case
 * and is therefore conservative for everything else: at 17.6% a daily leg goes a
 * full week unstamped 26% of the time (0.824^7) but a full month only 0.3% of the
 * time (0.824^30). A week-long window would demote live mainline routes on
 * ordinary sampling gaps; a month does not. */
const ROUTE_GRACE_SEC = 30 * 24 * 60 * 60;

/** Past the grace period, each of these halves a leg's evidence.
 *
 * Deliberately slower than the sampling model alone justifies — at 17.6% daily
 * stamping two months of silence already runs ~1e-5 against "still flown daily"
 * (0.824^60) — because the two error directions are not symmetric: seen_count
 * only ever grows, so wrongly demoting a live leg corrects itself the next time a
 * Starlink tail draws it, while wrongly promoting a dead one persists. */
const ROUTE_STALE_HALF_LIFE_SEC = 15 * 24 * 60 * 60;

/** Floor on the staleness discount: how much of a silent leg's evidence survives,
 * however long the silence runs. Without it, staleness alone eventually decides
 * and a lone sighting titles the page — the failure the discount exists to avoid.
 * With it, a leg still being seen leads a silent one only on evidence of its own:
 * it needs more than an eighth of the silent leg's observations. */
const ROUTE_MIN_STALE_WEIGHT = 1 / 8;

const MAX_ROUTE_PAIRS = 4;

/** Route pairs a flight number flies, scheduled legs first and best-evidenced
 * within that — the accumulated flight_routes cache unioned with the live
 * upcoming_flights window (which covers legs the cache hasn't recorded yet).
 *
 * Evidence is frequency discounted by silence, not frequency alone, because
 * flight_routes.seen_count accumulates for the life of a flight number. When a
 * number is reassigned to a new city pair, the retired leg keeps out-counting the
 * current one indefinitely, so callers that take routes[0] as "the" route — page
 * titles, meta descriptions, Flight JSON-LD — would advertise a route the flight
 * no longer flies.
 *
 * A live upcoming_flights row is proof of currency and wins outright. Failing
 * that (the window only reaches ~47h ahead, so a number with no near-term
 * assignment has none), route-cache staleness discounts frequency:
 * score = times x weight(silence), weight decaying from 1 to
 * ROUTE_MIN_STALE_WEIGHT. Staleness is measured from `now`, never from the
 * number's own freshest leg — anchored to the number, some leg is always "recent"
 * by construction and a single diversion recorded an hour ago would outrank the
 * daily route.
 *
 * A discount rather than a tier because a tier is a knife edge: with a binary
 * cutoff a page's title, meta description and JSON-LD flip the instant a leg
 * crosses 30 days unstamped, no matter how lopsided the counts, and flip back on
 * the next stamp. Discounting makes the promoted leg pay for the promotion in its
 * own observations, and makes the crossing gradual instead of instantaneous:
 * between the grace period and the floor the weight ramps down, so legs whose
 * counts are close change places while lopsided ones never do.
 *
 * Demotes rather than filters — a hard cutoff would leave cold-tail permalinks
 * with no route at all for the title and JSON-LD. */
export function getFlightRoutePairs(
  db: Database,
  variants: string[],
  airline?: AirlineFilter,
  now = unixNow(),
  max = MAX_ROUTE_PAIRS
): FlightRoutePair[] {
  const ph = placeholders(variants);
  const scoped = corroboratedRouteFilter(variants, airline);
  // A row that departed over a day ago is a ghost of a tail that stopped
  // refreshing, not a schedule — it falls back to decay scoring.
  const upcoming = withAirline(
    `SELECT departure_airport, arrival_airport, COUNT(*) AS times,
            CAST(AVG(arrival_time - departure_time) AS INTEGER) AS dur_sec,
            CASE WHEN MAX(departure_time) >= ? THEN 1 ELSE 0 END AS scheduled,
            MAX(last_updated) AS last_seen_at
     FROM upcoming_flights WHERE flight_number IN (${ph})`,
    airline,
    "",
    [now - DAY_SEC, ...variants]
  );
  const rows = db
    .query(
      `SELECT departure_airport, arrival_airport, SUM(times) AS times, MAX(dur_sec) AS dur_sec,
              MAX(scheduled) AS scheduled, MAX(last_seen_at) AS last_seen_at
       FROM (
         SELECT origin AS departure_airport, destination AS arrival_airport,
                seen_count AS times, duration_sec AS dur_sec, 0 AS scheduled,
                last_seen_at
         FROM flight_routes fr WHERE fr.flight_number IN (${ph}) AND ${scoped.clause}
         UNION ALL
         ${upcoming.sql} GROUP BY departure_airport, arrival_airport
       )
       -- An origin that equals its destination is a source artifact (returns and
       -- diversions come back logged as A->A), never a route. Dropping it here
       -- keeps it out of titles and JSON-LD, and out of the /route-planner/A/A
       -- link the permalink builds per row, which 404s by design.
       WHERE departure_airport <> arrival_airport
       GROUP BY departure_airport, arrival_airport
       ORDER BY scheduled DESC, times DESC`
    )
    .all(...variants, ...scoped.params, ...upcoming.params) as FlightRoutePair[];

  // A timestamp ahead of now is corrupt, not fresh (the test snapshot carries one
  // dated 2036). Counted as evidence it would pin a junk row to routes[0] forever,
  // since no amount of elapsed time ever catches up to it — so it counts as none.
  const silence = (r: FlightRoutePair) => {
    const t = r.last_seen_at ?? 0;
    return t > now ? now : now - t;
  };
  const score = (r: FlightRoutePair) => {
    if (r.scheduled === 1) return r.times;
    const stale = Math.max(0, silence(r) - ROUTE_GRACE_SEC);
    const weight = Math.max(2 ** (-stale / ROUTE_STALE_HALF_LIFE_SEC), ROUTE_MIN_STALE_WEIGHT);
    return r.times * weight;
  };

  return rows
    .sort((a, b) => b.scheduled - a.scheduled || score(b) - score(a) || b.times - a.times)
    .slice(0, max);
}

export interface FlightHistorySummary {
  /** Clean verified observations of aircraft flying this number. */
  total: number;
  starlink: number;
  /** Earliest check in `total` (unix seconds): these are verifier checks, not
   * departures, and the window is the whole log. Null when there are none. */
  first_checked_at: number | null;
  /** Aircraft types recently seen on the number, newest first. */
  aircraft_types: string[];
  last_starlink: { tail_number: string; checked_at: number } | null;
}

/** Observed Starlink record for one flight number, from the same clean-row
 * population the predictor trains on (so page copy and predictions agree). */
export function getFlightHistorySummary(
  db: Database,
  variants: string[],
  airline?: AirlineFilter
): FlightHistorySummary {
  const empty: FlightHistorySummary = {
    total: 0,
    starlink: 0,
    first_checked_at: null,
    aircraft_types: [],
    last_starlink: null,
  };
  const sources = verifierSources(airline);
  if (sources.length === 0) return empty;
  const ph = placeholders(variants);
  const where = withAirline(
    `flight_number IN (${ph})
       AND source IN (${placeholders(sources)}) AND ${CLEAN_OBSERVATION_WHERE}`,
    airline,
    "",
    [...variants, ...sources]
  );
  const counts = db
    .query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(has_starlink), 0) AS starlink,
              MIN(checked_at) AS first_checked_at
       FROM starlink_verification_log WHERE ${where.sql}`
    )
    .get(...where.params) as {
    total: number;
    starlink: number;
    first_checked_at: number | null;
  } | null;
  if (!counts || counts.total === 0) return empty;
  const types = db
    .query(
      `SELECT aircraft_type FROM starlink_verification_log
       WHERE ${where.sql} AND aircraft_type IS NOT NULL AND aircraft_type <> ''
       GROUP BY aircraft_type ORDER BY MAX(checked_at) DESC LIMIT 4`
    )
    .all(...where.params) as { aircraft_type: string }[];
  const last = db
    .query(
      `SELECT tail_number, checked_at FROM starlink_verification_log
       WHERE ${where.sql} AND has_starlink = 1 ORDER BY checked_at DESC LIMIT 1`
    )
    .get(...where.params) as { tail_number: string; checked_at: number } | null;
  return {
    total: counts.total,
    starlink: counts.starlink,
    first_checked_at: counts.first_checked_at,
    aircraft_types: types.map((t) => t.aircraft_type),
    last_starlink: last,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Single-tail lookups. tail_number is UNIQUE, but the airline filter is still
// load-bearing: without it, a tenant's FR24 fallback can resolve ANOTHER
// airline's tail to "verified yes" under its own branding (cross-tenant leak).
// ─────────────────────────────────────────────────────────────────────────────

export type ListedPlane = {
  Aircraft: string;
  OperatedBy: string;
  fleet: string;
  /** Since when the sheet lists it, where the listing is unverified (listedSinceSql). */
  listed_since: number | null;
  /** 1 where the settle that stands is Starlink, on united.com's reads. */
  verified: number;
  /** The listing alone doesn't count yet (listingHeldSql). */
  held: number;
} & ShopExitColumns;

export function getStarlinkPlaneByTail(
  db: Database,
  tail: string,
  airline?: AirlineFilter
): ListedPlane | null {
  // The column is declared `aircraft`, and a row is keyed by the declared
  // name: without the alias the row has no `Aircraft`, and the type is lost.
  // Our own fit-line listing past its count is no listing, as every count
  // reads it, for the minutes until it is taken away.
  const q = withAirline(
    `SELECT aircraft AS Aircraft, OperatedBy, fleet,
            ${listedSinceSql("starlink_planes")} AS listed_since,
            (airline = 'UA' AND ${observedStarlinkSql("starlink_planes.TailNumber", "starlink_planes.airline")}) AS verified,
            ${listingHeldSql("starlink_planes")} AS held, ${shopExitColumnsSql("starlink_planes")}
     FROM starlink_planes WHERE TailNumber = ?
       AND NOT ${idleFitLineListingSql("starlink_planes")}`,
    airline,
    "",
    [tail]
  );
  return db.query(q.sql).get(...q.params) as ListedPlane | null;
}

export function getFleetEntryByTail(
  db: Database,
  tail: string,
  airline?: AirlineFilter
): {
  starlink_status: string;
  verified_wifi: string | null;
  verified_at: number | null;
  aircraft_type: string | null;
  first_read_counted_at: number | null;
} | null {
  const q = withAirline(
    "SELECT starlink_status, verified_wifi, verified_at, aircraft_type, first_read_counted_at FROM united_fleet WHERE tail_number = ?",
    airline,
    "",
    [tail]
  );
  return db.query(q.sql).get(...q.params) as {
    starlink_status: string;
    verified_wifi: string | null;
    verified_at: number | null;
    aircraft_type: string | null;
    first_read_counted_at: number | null;
  } | null;
}

/** Airlines whose listed tails are polled on their own slow lap. */
function slowLapAirlines(): AirlineConfig[] {
  return enabledAirlines().filter((a) => (a.flightPollLapHours ?? 0) > 0);
}

/** The main updater queue, stalest first. Slow-lap airlines are left out:
 * getSlowLapTailDue hands their tails out one at a time. */
export function getStarlinkTailsByCheckAge(db: Database): string[] {
  const slow = slowLapAirlines().map((a) => a.code);
  const skip = slow.length ? `AND airline NOT IN (${placeholders(slow)})` : "";
  return (
    db
      .query(
        `SELECT TailNumber FROM starlink_planes WHERE TailNumber IS NOT NULL ${skip} ORDER BY last_flight_check ASC`
      )
      .all(...slow) as { TailNumber: string }[]
  ).map((r) => r.TailNumber);
}

/** A moved plane read less than this ago waits, its find kept: the shortest
 * wait needsFlightCheck sets a plane with flights. */
const MOVED_TAIL_REST_SEC = 3600;

/** A leg a look-up put a plane on, as the log holds it. */
interface MovedLeg {
  tail_number: string;
  flight_number: string;
  airline: string;
  departure_airport: string;
  arrival_airport: string | null;
  departure_time: number;
}

/**
 * The main-queue plane whose stored schedule most needs another read, because
 * a look-up of a flight has since found it elsewhere: on a leg its schedule
 * doesn't hold and that it can't fly beside one the schedule does. Until its
 * next read both flights say yes, and one of them is wrong. Soonest doubtful
 * departure first; null when there is none.
 *
 * The find is its own mark, a log row first seen since the plane was last
 * polled, so a restart loses none and two finds of one plane are one read.
 * Any poll ends it, a failed one too, and a plane whose last read failed is
 * never read early: a second empty answer takes the stored legs off
 * (dropUnconfirmedSchedule), and that rule counts on the reads being an
 * ordinary round apart. So a feed that answers the flight and the plane
 * differently for days gets one early read per find, not one per look-up; the
 * price is that a plane put back on a flight it once held waits its turn.
 *
 * A look-up that agrees with the schedule is no find, though a leg late past
 * midnight, or stored under a partner's code, has a new row: a leg counts as
 * held by its number (the schedule stores callsigns, hence slotFlightKey), or
 * by its minute and airports where the callsign hides the number.
 *
 * Only planes that answer yes are read early, and only for a look-up's find,
 * which comes from the same source as the schedule. The airline's own site
 * can know of a swap hours before that source does: read then, the plane's old
 * schedule would take the placed row off (site-swap.ts) and the right yes with
 * it. So a check's find waits for the plane's ordinary turn.
 */
export function getMovedTailDue(db: Database, now = unixNow()): string | null {
  const slow = slowLapAirlines().map((a) => a.code);
  const skip = slow.length ? `AND sp.airline NOT IN (${placeholders(slow)})` : "";
  // CROSS JOIN fixes the order: planes, then the few log rows newer than each
  // one's last poll, and the schedule only for those.
  const found = db
    .query(
      `SELECT l.tail_number, l.flight_number, l.airline, l.departure_airport, l.arrival_airport,
              l.departure_time
       FROM starlink_planes sp
       CROSS JOIN flight_assignment_log l
         ON l.tail_number = sp.TailNumber AND l.first_seen > sp.last_flight_check
        AND l.departure_time > ? AND l.withdrawn_at IS NULL AND l.looked_up = 1
       CROSS JOIN upcoming_flights u
         ON u.tail_number = sp.TailNumber AND u.departure_time > ? AND ${scheduleReadRow("u")}
        AND ${cantFlyBothSql("u", "l")}
       WHERE sp.last_flight_check BETWEEN 1 AND ? AND COALESCE(sp.consecutive_failures, 0) = 0
         ${skip}
         AND ${equippedSql("sp")}
       ORDER BY u.departure_time, sp.TailNumber`
    )
    .all(now - DAY_SEC, now, now - MOVED_TAIL_REST_SEC, ...slow) as MovedLeg[];
  const stored = db.query(
    `SELECT flight_number, airline, arrival_airport, departure_time FROM upcoming_flights
     WHERE tail_number = ? AND departure_airport = ? AND ABS(departure_time - ?) < ${DAY_SEC / 2}
       AND ${scheduleReadRow()}`
  );
  const held = (leg: MovedLeg) =>
    (
      stored.all(leg.tail_number, leg.departure_airport, leg.departure_time) as Omit<
        MovedLeg,
        "tail_number" | "departure_airport"
      >[]
    ).some(
      (s) =>
        slotFlightKey(s.flight_number, s.airline) ===
          slotFlightKey(leg.flight_number, leg.airline) ||
        (s.departure_time === leg.departure_time && s.arrival_airport === leg.arrival_airport)
    );
  return found.find((leg) => !held(leg))?.tail_number ?? null;
}

/**
 * The stalest listed tail of a slow-lap airline, when two things hold: that
 * tail's own last poll is a lap old, and the airline's newest poll is a slot
 * old (the lap divided by its tail count), less one updater tick.
 *
 * The first keeps the lap at its length: a slot alone waits for the next tick
 * every time, and 136 such waits made a 24 h lap run 24.7 h. The second
 * spreads the tails over the lap, after a deploy and after an outage alike,
 * so they are never polled as one block: as a block they held every other
 * airline's refresh for an hour a lap and left their own freshness gauge
 * silent for the rest. The tick taken off the slot lets a tail whose turn has
 * come go at its own tick, not one later.
 *
 * Both are read from the table, so a restart changes nothing. A stamp ahead
 * of the clock (a clock set back, a bad write) is not counted as the newest
 * poll: counted, it would hold the whole airline until the clock passed it.
 * The tail that carries it waits, as it would in the main queue.
 */
export function getSlowLapTailDue(db: Database, now = unixNow(), tickSec = 0): string | null {
  for (const a of slowLapAirlines()) {
    const lapSec = (a.flightPollLapHours as number) * 3600;
    const q = db
      .query(
        `SELECT COUNT(*) AS n,
                MAX(CASE WHEN COALESCE(last_flight_check, 0) <= ?1
                         THEN COALESCE(last_flight_check, 0) ELSE 0 END) AS newest
         FROM starlink_planes WHERE airline = ?2 AND TailNumber IS NOT NULL`
      )
      .get(now, a.code) as { n: number; newest: number | null };
    if (q.n === 0 || now - (q.newest ?? 0) < lapSec / q.n - tickSec) continue;
    const row = db
      .query(
        `SELECT TailNumber, COALESCE(last_flight_check, 0) AS at
         FROM starlink_planes WHERE airline = ? AND TailNumber IS NOT NULL
         ORDER BY at ASC, TailNumber LIMIT 1`
      )
      .get(a.code) as { TailNumber: string; at: number } | null;
    if (row && now - row.at >= lapSec) return row.TailNumber;
  }
  return null;
}

/** A roster tail an airline's rosterPollLap covers, with its last poll. */
interface RosterLapTail {
  tail_number: string;
  polled_at: number;
}

/**
 * The tails an airline's rosterPollLap polls: its roster's planes of that
 * subfleet's types that no list of ours names (a listed one is the main
 * queue's), less freighters and types the programme leaves out. Empty for an
 * airline with no such lap.
 */
function rosterLapTails(db: Database, cfg: AirlineConfig, tail?: string): RosterLapTail[] {
  const lap = cfg.rosterPollLap;
  const families = lap ? cfg.subfleets.find((s) => s.key === lap.subfleet)?.families : undefined;
  if (!families) return [];
  const rows = db
    .query(
      `SELECT uf.tail_number, uf.aircraft_type, COALESCE(uf.flights_polled_at, 0) AS polled_at
       FROM united_fleet uf
       WHERE uf.airline = ? ${tail === undefined ? "" : "AND uf.tail_number = ?"}
         AND NOT EXISTS (SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = uf.tail_number)`
    )
    .all(...(tail === undefined ? [cfg.code] : [cfg.code, tail])) as Array<
    RosterLapTail & { aircraft_type: string | null }
  >;
  return rows
    .filter((r) => {
      const family = normalizeAircraftType(r.aircraft_type);
      return (
        families.includes(family) &&
        !isFreighterFamily(family) &&
        !isOutsideProgramme(cfg.code, family)
      );
    })
    .map(({ tail_number, polled_at }) => ({ tail_number, polled_at }));
}

/** Whether `tail` is one an airline's rosterPollLap polls. */
export function isRosterLapTail(db: Database, airline: string, tail: string): boolean {
  const cfg = AIRLINES[airline];
  return !!cfg?.rosterPollLap && rosterLapTails(db, cfg, tail).length > 0;
}

/**
 * The stalest tail of an airline's roster lap, on getSlowLapTailDue's two
 * conditions: its own last poll is a lap old, and the airline's newest roster
 * poll is a slot old (the lap over its tail count), less one tick. So the lap
 * takes its tail count of polls a lap and no more, spread evenly, from the
 * first tick after a deploy as after an outage; the rest stay the main
 * queue's. Read from the table, so a restart changes nothing.
 */
export function getRosterLapTailDue(db: Database, now = unixNow(), tickSec = 0): string | null {
  for (const a of enabledAirlines()) {
    if (!a.rosterPollLap) continue;
    const tails = rosterLapTails(db, a);
    if (tails.length === 0) continue;
    const lapSec = a.rosterPollLap.hours * 3600;
    // A stamp ahead of the clock is not the newest poll: counted, it would
    // hold the whole lap until the clock passed it.
    const newest = Math.max(0, ...tails.map((t) => (t.polled_at <= now ? t.polled_at : 0)));
    if (now - newest < lapSec / tails.length - tickSec) continue;
    const stalest = tails.reduce((a, b) =>
      b.polled_at < a.polled_at || (b.polled_at === a.polled_at && b.tail_number < a.tail_number)
        ? b
        : a
    );
    if (now - stalest.polled_at >= lapSec) return stalest.tail_number;
  }
  return null;
}

/** Note a poll of `tail`'s flights on its roster row, whatever it returned. */
export function stampFlightsPolled(db: Database, tail: string, now = unixNow()): void {
  db.query("UPDATE united_fleet SET flights_polled_at = ? WHERE tail_number = ?").run(now, tail);
}

export function updateLastFlightCheck(db: Database, tailNumber: string, success = true) {
  const now = unixNow();
  if (success) {
    db.query(
      "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 1, consecutive_failures = 0 WHERE TailNumber = ?"
    ).run(now, tailNumber);
  } else {
    db.query(
      "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 0, consecutive_failures = consecutive_failures + 1 WHERE TailNumber = ?"
    ).run(now, tailNumber);
  }
}

export function needsFlightCheck(db: Database, tailNumber: string): boolean {
  const now = unixNow();

  // Single optimized query combining plane data with flight info
  const data = db
    .query(`
    SELECT
      sp.last_flight_check,
      sp.last_check_successful,
      sp.consecutive_failures,
      COUNT(uf.id) as flight_count,
      MIN(CASE WHEN uf.departure_time > ? THEN uf.departure_time ELSE NULL END) as next_departure,
      MAX(CASE WHEN uf.departure_time > ? THEN uf.departure_time ELSE NULL END) as latest_departure
    FROM starlink_planes sp
    LEFT JOIN upcoming_flights uf ON sp.TailNumber = uf.tail_number
    WHERE sp.TailNumber = ?
    GROUP BY sp.TailNumber
  `)
    .get(now, now, tailNumber) as {
    last_flight_check: number;
    last_check_successful: number;
    consecutive_failures: number;
    flight_count: number;
    next_departure: number | null;
    latest_departure: number | null;
  } | null;

  if (!data) return false;

  const lastCheck = data.last_flight_check || 0;
  const lastCheckSuccessful = data.last_check_successful || 0;
  const consecutiveFailures = data.consecutive_failures || 0;
  const hasFlights = data.next_departure !== null;
  const nextDeparture = data.next_departure;
  const latestDeparture = data.latest_departure;

  if (lastCheck === 0) {
    return true;
  }

  const hoursSinceLastCheck = (now - lastCheck) / 3600;

  if (!lastCheckSuccessful && consecutiveFailures > 0) {
    // Exponential backoff: 0.5hr, 1hr, 2hr, 4hr, then cap at 4hr
    const backoffHours = Math.min(4, 2 ** (consecutiveFailures - 1) * 0.5);
    return hoursSinceLastCheck > backoffHours;
  }

  if (!hasFlights) {
    const thresholdHours = 2 + Math.random() * 2;
    return hoursSinceLastCheck > thresholdHours;
  }

  const hoursToNextFlight = nextDeparture ? (nextDeparture - now) / 3600 : 999;
  const hoursToLatestFlight = latestDeparture ? (latestDeparture - now) / 3600 : 999;

  if (hoursToNextFlight <= 6) {
    const thresholdHours = 1 + Math.random() * 0.5;
    return hoursSinceLastCheck > thresholdHours;
  }

  if (hoursToLatestFlight <= 24) {
    const thresholdHours = 2 + Math.random() * 2;
    return hoursSinceLastCheck > thresholdHours;
  }

  const thresholdHours = 4 + Math.random() * 4;
  return hoursSinceLastCheck > thresholdHours;
}

// ============================================
// Starlink Verification Log Functions
// ============================================

/**
 * Log a verification check result
 */
export function logVerification(
  db: Database,
  entry: Omit<VerificationLogEntry, "id" | "checked_at">
): void {
  const now = unixNow();
  db.query(`
    INSERT INTO starlink_verification_log
    (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline, route)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.tail_number,
    entry.source,
    now,
    entry.has_starlink === null ? null : entry.has_starlink ? 1 : 0,
    entry.wifi_provider,
    entry.aircraft_type,
    entry.flight_number,
    entry.error,
    entry.tail_confirmed ?? null,
    entry.airline,
    entry.route ?? null
  );
}

/**
 * Drop subprocess-crash rows that carry no observation. Aircraft-mismatch
 * rows are kept — they document tail-on-flight assignments. The 7-day window
 * stays above needsVerification's max ~96h jitter so retry-storm protection
 * holds.
 */
export function pruneCrashRows(db: Database): number {
  const cutoff = unixNow() - 7 * DAY_SEC;
  const result = db
    .query(`
      DELETE FROM starlink_verification_log
      WHERE has_starlink IS NULL
        AND error LIKE 'Process exited with code%'
        AND checked_at < ?
    `)
    .run(cutoff);
  return result.changes;
}

/**
 * Next united_fleet tail (alaska-json airlines) that has no future upcoming_flights row.
 * Breaks the circular dep where getNextAlaskaVerifyTarget requires upcoming_flights but
 * the flight-updater only populates upcoming_flights for starlink_planes tails.
 */
export function getNextFleetTailNeedingFlights(
  db: Database,
  exclude: string[] = []
): string | null {
  const codes = enabledAirlines()
    .filter((a) => a.verifierBackend === "alaska-json")
    .map((a) => a.code);
  if (codes.length === 0) return null;
  const now = unixNow();
  const codePh = placeholders(codes);
  const exPh = exclude.length ? `AND uf.tail_number NOT IN (${placeholders(exclude)})` : "";
  const row = db
    .query(`
      SELECT uf.tail_number
      FROM united_fleet uf
      WHERE uf.airline IN (${codePh})
        ${exPh}
        AND NOT EXISTS (
          SELECT 1 FROM upcoming_flights f
          WHERE f.tail_number = uf.tail_number AND f.departure_time > ?
        )
      ORDER BY uf.verified_at IS NOT NULL, uf.verified_at ASC, uf.tail_number
      LIMIT 1
    `)
    .get(...codes, ...exclude, now) as { tail_number: string } | null;
  return row?.tail_number ?? null;
}

/**
 * Lowest tier of the flight updater: a non-equipped roster tail of a
 * fleetFallbackFlights airline with no future upcoming row, stalest poll
 * first. Callers consult it only after both the equipped queue and the
 * alaska-json fallback come back empty: those tails have verified_at NULL and
 * "F-…" sorts before "N…", so merging it into that query would starve AS's
 * unknown-tail verification.
 */
export function getNextCommunityFleetTailNeedingFlights(
  db: Database,
  exclude: readonly string[] = []
): string | null {
  const codes = enabledAirlines()
    .filter((a) => a.fleetFallbackFlights)
    .map((a) => a.code);
  if (codes.length === 0) return null;
  const now = unixNow();
  const skip = new Set(exclude);
  const rows = db
    .query(`
      SELECT uf.tail_number, uf.aircraft_type, uf.airline
      FROM united_fleet uf
      WHERE uf.airline IN (${placeholders(codes)})
        AND NOT EXISTS (
          SELECT 1 FROM starlink_planes sp
          WHERE sp.TailNumber = uf.tail_number AND ${equippedSql("sp")}
        )
        AND NOT EXISTS (
          SELECT 1 FROM upcoming_flights f
          WHERE f.tail_number = uf.tail_number AND f.departure_time > ?
        )
      ORDER BY (SELECT MAX(f.last_updated) FROM upcoming_flights f
                WHERE f.tail_number = uf.tail_number AND ${scheduleReadRow("f")}) ASC, uf.tail_number
    `)
    .all(...codes, now) as { tail_number: string; aircraft_type: string | null; airline: string }[];
  const next = rows.find((r) => {
    if (skip.has(r.tail_number)) return false;
    const family = normalizeAircraftType(r.aircraft_type);
    return !isFreighterFamily(family) && !isOutsideProgramme(r.airline, family);
  });
  return next?.tail_number ?? null;
}

export function getTailAirline(db: Database, tail: string): string | null {
  const row = db.query("SELECT airline FROM united_fleet WHERE tail_number = ?").get(tail) as {
    airline: string;
  } | null;
  return row?.airline ?? null;
}

// ── Community fleet guide (fleet_guide_tails) ─────────────────────────────────

export type GuideMark = "starlink" | "legacy" | "none";

export interface TypeProgress {
  key: string;
  label: string;
  equipped: number;
  total: number;
  /** Roster tails of this type the guide doesn't list yet (new deliveries). */
  notInGuide: number;
  /** A programExclusions family: shown, never summed into a denominator. */
  excluded: boolean;
  /** Why an excluded type is out; unset when `excluded` is false. */
  exclusionReason?: ProgrammeExclusionReason;
}

/** Equipped/total per programme type from the full roster. Freighters are
 * dropped; excluded families come back flagged, never summed. Ordered by
 * share, then fleet size, excluded rows last. */
export function getTypeProgress(db: Database, airline: string): TypeProgress[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const guide = new Set(
    (
      db.query("SELECT tail_number FROM fleet_guide_tails WHERE airline = ?").values(airline) as [
        string,
      ][]
    ).map(([t]) => t)
  );
  const byKey = new Map<string, TypeProgress>();
  // The whole roster, not programmeRoster: excluded families are shown
  // (flagged), only freighters are dropped.
  for (const t of fleetRoster(db, airline)) {
    if (isFreighterFamily(t.family)) continue;
    const { key, label } = programTypeOf(cfg, t.aircraft_type);
    const excluded = isOutsideProgramme(airline, t.family);
    const acc = byKey.get(key) ?? {
      key,
      label,
      equipped: 0,
      total: 0,
      notInGuide: 0,
      excluded,
      ...(excluded ? { exclusionReason: programmeExclusionReason(airline) } : {}),
    };
    acc.total++;
    if (t.equipped) acc.equipped++;
    if (guide.size > 0 && !guide.has(t.tail_number)) acc.notInGuide++;
    byKey.set(key, acc);
  }
  const share = (t: TypeProgress) => (t.total > 0 ? t.equipped / t.total : 0);
  return [...byKey.values()].sort(
    (a, b) =>
      Number(a.excluded) - Number(b.excluded) ||
      share(b) - share(a) ||
      b.total - a.total ||
      a.label.localeCompare(b.label)
  );
}

export interface FleetGuideTail {
  tail: string;
  /** Roster type string; null for a guide-only tail. */
  aircraftType: string | null;
  mark: GuideMark | null;
  inRoster: boolean;
  /** Was listed ★ and ingested, but the guide no longer marks it. */
  delisted: boolean;
}

/** Every roster tail plus guide-only tails (retired or re-registered since),
 * so a lookup for either still gets an answer. Freighters are dropped. */
export function getFleetGuideTails(db: Database, airline: string): FleetGuideTail[] {
  const rows = db
    .query(
      `SELECT uf.tail_number AS tail, uf.aircraft_type, g.mark, 1 AS in_roster,
              CASE WHEN substr(sp.sheet_gid, 1, 10) = 'flyertalk_' THEN 1 ELSE 0 END AS listed
       FROM united_fleet uf
       LEFT JOIN fleet_guide_tails g
              ON g.airline = uf.airline AND g.tail_number = uf.tail_number
       LEFT JOIN starlink_planes sp
              ON sp.TailNumber = uf.tail_number AND sp.airline = uf.airline
       WHERE uf.airline = ?
       UNION ALL
       SELECT g.tail_number, NULL, g.mark, 0, 0
       FROM fleet_guide_tails g
       WHERE g.airline = ?
         AND NOT EXISTS (SELECT 1 FROM united_fleet uf WHERE uf.tail_number = g.tail_number)
       ORDER BY tail`
    )
    .all(airline, airline) as {
    tail: string;
    aircraft_type: string | null;
    mark: GuideMark | null;
    in_roster: number;
    listed: number;
  }[];
  return rows
    .filter((r) => !isFreighterFamily(normalizeAircraftType(r.aircraft_type)))
    .map((r) => ({
      tail: r.tail,
      aircraftType: r.aircraft_type,
      mark: r.mark,
      inRoster: r.in_roster === 1,
      delisted: r.listed === 1 && r.mark !== "starlink",
    }));
}

export interface UnequippedAssignment {
  tail_number: string;
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: number;
  arrival_time: number | null;
  last_updated: number;
  aircraft_type: string | null;
  mark: GuideMark | null;
  guide_updated: string | null;
}

/** The complement of getFlightAssignments: flights whose assigned tail is on
 * the roster but not equipped. Lets a community-source airline name the
 * assigned tail and its guide status without a live lookup. */
export function getUnequippedAssignments(
  db: Database,
  flightNumberVariants: readonly string[],
  startOfDay: number,
  endOfDay: number,
  airline?: AirlineFilter
): UnequippedAssignment[] {
  if (flightNumberVariants.length === 0) return [];
  const q = withAirline(
    `SELECT u.tail_number, u.flight_number, u.departure_airport, u.arrival_airport,
            u.departure_time, u.arrival_time, u.last_updated, f.aircraft_type, g.mark, g.guide_updated
     FROM upcoming_flights u
     INNER JOIN united_fleet f ON f.tail_number = u.tail_number
     LEFT JOIN fleet_guide_tails g
            ON g.airline = f.airline AND g.tail_number = f.tail_number
     WHERE u.flight_number IN (${placeholders(flightNumberVariants)})
       AND u.departure_time >= ? AND u.departure_time < ?
       AND NOT EXISTS (
         SELECT 1 FROM starlink_planes sp
         WHERE sp.TailNumber = u.tail_number AND ${equippedSql("sp")}
       )`,
    airline,
    "u",
    [...flightNumberVariants, startOfDay, endOfDay]
  );
  return db
    .query(`${q.sql} ORDER BY u.last_updated DESC`)
    .all(...q.params) as UnequippedAssignment[];
}

/**
 * The next roster tail to check against the airline's site. A tail the
 * roster lap polls is never one: the site shows which aircraft flies a
 * flight and not its Wi-Fi, so a read of an unlisted 737 or 787 settles
 * nothing, and the lap's flights would otherwise add a read for each.
 */
export function getNextAlaskaVerifyTarget(
  db: Database,
  airline: "AS" | "HA"
): { tail_number: string; aircraft_type: string | null; fleet: string | null } | null {
  const now = unixNow();
  const cfg = AIRLINES[airline];
  const lapped = cfg ? rosterLapTails(db, cfg).map((t) => t.tail_number) : [];
  const skip = lapped.length ? `AND uf.tail_number NOT IN (${placeholders(lapped)})` : "";
  // A paused reader makes one try a day (reader-hold.ts), and a tail whose
  // flight has no page would use up every one: a failed tail is then left out
  // for as long as one that was answered.
  const failedHoldHours =
    readerStatus(db, "alaska_site").state === "reading"
      ? ALASKA_FETCH_FAILED_HOLD_HOURS
      : ALASKA_VERIFY_THRESHOLD_HOURS;
  return db
    .query(`
      SELECT uf.tail_number, uf.aircraft_type, uf.fleet
      FROM united_fleet uf
      WHERE uf.airline = ?
        AND (uf.verified_at IS NULL OR uf.verified_at < ?)
        AND EXISTS (SELECT 1 FROM upcoming_flights f WHERE f.tail_number = uf.tail_number AND f.departure_time > ?)
        AND NOT EXISTS (
          SELECT 1 FROM starlink_verification_log l
          WHERE l.tail_number = uf.tail_number AND l.error = 'fetch_failed' AND l.checked_at > ?
        )
        ${skip}
      ORDER BY uf.verified_at IS NOT NULL, uf.verified_at ASC
      LIMIT 1
    `)
    .get(
      airline,
      now - ALASKA_VERIFY_THRESHOLD_HOURS * 3600,
      now,
      now - failedHoldHours * 3600,
      ...lapped
    ) as {
    tail_number: string;
    aircraft_type: string | null;
    fleet: string | null;
  } | null;
}

const ALASKA_VERIFY_THRESHOLD_HOURS = 168;
// A failed fetch leaves verified_at alone, so the same tail stays at the head
// of the queue. When the failure belongs to that tail's flight (alaskaair.com
// has no status page for a ferry flight number) and not to the site, retrying
// it every tick starves the airline's whole queue and trips its outage
// breaker. The failed tail steps aside and the next due tail takes the turn.
const ALASKA_FETCH_FAILED_HOLD_HOURS = 6;

export function getNextFlightForTail(
  db: Database,
  tail: string
): { flight_number: string; departure_time: number; departure_airport: string } | null {
  return db
    .query(`
      SELECT flight_number, departure_time, departure_airport FROM upcoming_flights
      WHERE tail_number = ? AND departure_time > ?
      ORDER BY departure_time ASC LIMIT 1
    `)
    .get(tail, unixNow()) as {
    flight_number: string;
    departure_time: number;
    departure_airport: string;
  } | null;
}

// Emit fleet.status_change at the write site so every mutator path is
// covered, not just the discovery scan (which can be starved during outages).
function emitFleetStatusChange(
  prev: { starlink_status: string | null; fleet: string | null; airline: string | null } | null,
  next: StarlinkStatus
): void {
  if (!prev || prev.starlink_status === next) return;
  metrics.increment(COUNTERS.FLEET_STATUS_CHANGE, {
    fleet: normalizeFleet(prev.fleet),
    from: normalizeStarlinkStatus(prev.starlink_status),
    to: normalizeStarlinkStatus(next),
    airline: normalizeAirlineTag(prev.airline),
  });
}

function getFleetStatusRow(
  db: Database,
  tail: string
): { starlink_status: string | null; fleet: string | null; airline: string | null } | null {
  return db
    .query("SELECT starlink_status, fleet, airline FROM united_fleet WHERE tail_number = ?")
    .get(tail) as {
    starlink_status: string | null;
    fleet: string | null;
    airline: string | null;
  } | null;
}

export function setFleetVerified(
  db: Database,
  tail: string,
  wifi: string | null,
  status: StarlinkStatus
): void {
  const now = unixNow();
  const prev = getFleetStatusRow(db, tail);
  db.query(
    "UPDATE united_fleet SET verified_wifi = ?, verified_at = ?, starlink_status = ? WHERE tail_number = ?"
  ).run(wifi, now, status, tail);
  emitFleetStatusChange(prev, status);
}

export function touchFleetVerifiedAt(db: Database, tail: string): void {
  db.query("UPDATE united_fleet SET verified_at = ? WHERE tail_number = ?").run(unixNow(), tail);
}

/**
 * How long a check of `tailNumber` from `source` stays current, in hours: the
 * source's base window (or `hoursThreshold`), spread ±33% by tail so checks
 * do not bunch.
 */
export function verificationWindowHours(
  tailNumber: string,
  source: VerificationSource,
  hoursThreshold?: number
): number {
  // Base thresholds by source (will be jittered ±33%)
  const baseThresholds: Record<VerificationSource, number> = {
    united: 72, // 3 days for United (to avoid spam)
    flightradar24: 24, // 1 day for FR24
    spreadsheet: 1, // 1 hour for spreadsheet (primary source)
    alaska: ALASKA_VERIFY_THRESHOLD_HOURS,
    qatar: 24, // qatar-fltstatus is schedule-grade; daily is plenty
  };

  const baseThreshold = hoursThreshold ?? baseThresholds[source];

  // Add deterministic jitter: ±33% based on tail number
  // This distributes checks evenly across planes
  const jitter = (tailHash(tailNumber) % 1000) / 1000;
  const jitterRange = baseThreshold * 0.33; // ±33%
  return baseThreshold - jitterRange + jitter * 2 * jitterRange;
}

/**
 * Check if a plane needs verification from a specific source
 * Uses jittered thresholds to distribute checks over time:
 * - United: 48-96 hours (centered on 72)
 * - FR24: 18-30 hours (centered on 24)
 * - Spreadsheet: 0.5-1.5 hours (centered on 1)
 */
export function needsVerification(
  db: Database,
  tailNumber: string,
  source: VerificationSource,
  hoursThreshold?: number
): boolean {
  const threshold = verificationWindowHours(tailNumber, source, hoursThreshold);

  const now = unixNow();
  const cutoff = now - threshold * 3600;

  // A tail is "recently checked" if we've logged ANY attempt for it, not
  // just clean ones. Persistent errors (aircraft mismatch, subprocess crash,
  // tail-not-extracted) won't resolve on retry — re-attempting every 60s
  // just burns rate limit. N521GJ retry-stormed 108 times in 6h because
  // "Process exited with code 1" wasn't in the old whitelist. The verifier's
  // 48-96h jitter schedule is the right cadence for a second attempt.
  const lastCheck = db
    .query(`
    SELECT checked_at FROM starlink_verification_log
    WHERE tail_number = ? AND source = ? AND checked_at > ?
    ORDER BY checked_at DESC
    LIMIT 1
  `)
    .get(tailNumber, source, cutoff) as { checked_at: number } | null;

  return !lastCheck;
}

/**
 * The tail's newest check from `source` read Starlink cleanly: no error, and
 * the page did not name another aircraft. An older positive behind a newer
 * failure or negative does not count.
 */
export function lastCheckConfirmedStarlink(
  db: Database,
  tailNumber: string,
  source: VerificationSource
): boolean {
  const last = db
    .query(`
    SELECT has_starlink, error, tail_confirmed FROM starlink_verification_log
    WHERE tail_number = ? AND source = ?
    ORDER BY checked_at DESC, id DESC
    LIMIT 1
  `)
    .get(tailNumber, source) as {
    has_starlink: number | null;
    error: string | null;
    tail_confirmed: number | null;
  } | null;
  return last?.has_starlink === 1 && last.error === null && last.tail_confirmed !== 0;
}

/**
 * Each UA tail's newest check from `source` since `sinceSec` (unix seconds).
 * A tail that is absent had none in that time. One query for a whole fleet's
 * worth of needsVerification answers, and the order to take the due ones in.
 */
export function getLastCheckTimes(
  db: Database,
  source: VerificationSource,
  sinceSec: number
): Map<string, number> {
  const rows = db
    .query(
      `SELECT tail_number, MAX(checked_at) AS last FROM starlink_verification_log
       WHERE airline = 'UA' AND source = ? AND checked_at > ?
       GROUP BY tail_number`
    )
    .all(source, sinceSec) as { tail_number: string; last: number }[];
  return new Map(rows.map((r) => [r.tail_number, r.last]));
}

/**
 * The error of a united.com row whose page showed another aircraft on the
 * flight; the tail it names follows. Such a check writes a second row, for
 * that aircraft (the swap capture), in the same transaction, so it is the
 * very next row of the log.
 */
export const UNITED_MISMATCH_ERROR_PREFIX = "Aircraft mismatch: flight has ";

/**
 * When each united.com check logged since `sinceSec` was made (unix seconds,
 * oldest first): one per check. A swap capture's row is the same check as the
 * mismatch row before it, so it is left out; the check budget's boot read
 * took each one as a check its ledger missed (18 on 19 Dec 2026).
 */
export function getRecentUnitedCheckTimes(db: Database, sinceSec: number): number[] {
  return (
    db
      .query(
        `SELECT v.checked_at FROM starlink_verification_log v
         WHERE v.airline = 'UA' AND v.source = 'united' AND v.checked_at > ?
           AND NOT EXISTS (
             SELECT 1 FROM starlink_verification_log m
             WHERE m.id = v.id - 1 AND m.airline = v.airline AND m.source = v.source
               AND m.flight_number IS v.flight_number
               AND m.error = ? || v.tail_number
           )
         ORDER BY v.checked_at`
      )
      .all(sinceSec, UNITED_MISMATCH_ERROR_PREFIX) as { checked_at: number }[]
  ).map((r) => r.checked_at);
}

/**
 * Get verification stats summary
 */
export function getVerificationStats(db: Database): {
  total_checks: number;
  checks_by_source: Record<VerificationSource, number>;
  verified_starlink: number;
  verified_not_starlink: number;
  errors: number;
  last_24h_checks: number;
} {
  const total = db.query("SELECT COUNT(*) as count FROM starlink_verification_log").get() as {
    count: number;
  };

  const bySource = db
    .query(`
    SELECT source, COUNT(*) as count FROM starlink_verification_log GROUP BY source
  `)
    .all() as { source: string; count: number }[];

  const verified = db
    .query(`
    SELECT
      SUM(CASE WHEN has_starlink = 1 THEN 1 ELSE 0 END) as starlink,
      SUM(CASE WHEN has_starlink = 0 THEN 1 ELSE 0 END) as not_starlink,
      SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) as errors
    FROM starlink_verification_log
  `)
    .get() as { starlink: number; not_starlink: number; errors: number };

  const now = unixNow();
  const last24h = db
    .query(`
    SELECT COUNT(*) as count FROM starlink_verification_log WHERE checked_at > ?
  `)
    .get(now - 24 * 3600) as { count: number };

  const sourceMap: Record<VerificationSource, number> = {
    united: 0,
    flightradar24: 0,
    spreadsheet: 0,
    alaska: 0,
    qatar: 0,
  };
  for (const row of bySource) {
    if (row.source in sourceMap) {
      sourceMap[row.source as VerificationSource] = row.count;
    }
  }

  return {
    total_checks: total.count,
    checks_by_source: sourceMap,
    verified_starlink: verified.starlink || 0,
    verified_not_starlink: verified.not_starlink || 0,
    errors: verified.errors || 0,
    last_24h_checks: last24h.count,
  };
}

export interface WifiConsensus {
  verdict: string | null;
  n: number;
  starlinkPct: number;
  reason: string;
  /** Which rule decided; the bounded tag for settle metrics. */
  rule?: SettleRule;
}

/**
 * united.com flaps Starlink↔"Not offered" on regionals: in the Aug-29 snapshot
 * every one of 34 runs of 3+ consecutive None after a Starlink observation
 * went back to Starlink. So while regionalFlapSql holds (a Starlink read on
 * united.com, and not yet REGIONAL_FLAP_ENDS since the last one), a united
 * "None" is not evidence — only a named competing provider (Viasat,
 * Panasonic, Thales, Gogo) can flip it negative. Tails with no Starlink
 * history (N786SK: 20× None) keep None as a real verdict, and so does a tail
 * whose flap has ended (N641SY), unless its Starlink history is established
 * (ESTABLISHED_STARLINK). There None stays no evidence either way: only
 * SUSTAINED_OTHER's named reads overturn such a history, and a month of None
 * fed to holdEstablishedStarlink would come out a Starlink verdict, counting
 * a listing our reads had settled off Starlink.
 */
const DISCOUNT_UNITED_NONE_AFTER_STARLINK = true;

function isUnitedNoneObservation(o: {
  has_starlink: number;
  wifi_provider: string | null;
  source?: string;
}): boolean {
  return (
    o.source === "united" &&
    o.has_starlink === 0 &&
    (o.wifi_provider == null || o.wifi_provider.trim() === "" || o.wifi_provider === "None")
  );
}

function regionalFlapHolds(db: Database, tailNumber: string, airline: AirlineFilter): boolean {
  const ofTail =
    airline === undefined
      ? "tail_number = _q.tail"
      : "tail_number = _q.tail AND airline IN (SELECT value FROM json_each(_q.airlines))";
  const row = db
    .query(
      `SELECT ${regionalFlapSql(ofTail)} AS flap
       FROM (SELECT ? AS tail, ? AS airlines) _q`
    )
    .get(tailNumber, JSON.stringify(airline === undefined ? [] : airlineCodes(airline))) as {
    flap: number;
  };
  return row.flap === 1;
}

type ConsensusObservation = {
  has_starlink: number;
  wifi_provider: string;
  source?: string;
  checked_at?: number;
};

interface ConsensusRule {
  windowDays: number;
  minObs: number;
  threshold: number;
}

const DEFAULT_CONSENSUS_RULE: ConsensusRule = {
  windowDays: TRAILING_WINDOW_DAYS,
  minObs: 2,
  threshold: 0.7,
};

const NONE_ONLY_AFTER_STARLINK: WifiConsensus = {
  verdict: null,
  n: 0,
  starlinkPct: 0,
  reason: "None-only after prior Starlink (regional flap), inconclusive",
  rule: "regional_flap",
};

/** United "None" flaps dropped while the tail's regional flap holds, or on an
 * established Starlink history; null when nothing named survives (see
 * DISCOUNT_UNITED_NONE_AFTER_STARLINK). */
function discountRegionalFlaps(
  obs: ConsensusObservation[],
  flapHolds: () => boolean,
  history: () => StarlinkHistory | null
): ConsensusObservation[] | null {
  if (!DISCOUNT_UNITED_NONE_AFTER_STARLINK || !obs.some(isUnitedNoneObservation)) return obs;
  if (!flapHolds() && !establishedStarlink(history())) return obs;
  const named = obs.filter((o) => !isUnitedNoneObservation(o));
  return named.length === 0 ? null : named;
}

/** The settling rule over one tail's clean tail_confirmed observations, newest first. */
function settleConsensus(obs: ConsensusObservation[], rule: ConsensusRule): WifiConsensus {
  const { windowDays, minObs, threshold } = rule;
  const n = obs.length;
  const starlinkObs = obs.filter((o) => o.has_starlink === 1).length;
  const starlinkPct = n > 0 ? starlinkObs / n : 0;

  if (n < minObs) {
    return {
      verdict: null,
      n,
      starlinkPct,
      reason: `insufficient recent obs (${n} in last ${windowDays}d, need ${minObs})`,
      rule: "insufficient",
    };
  }

  // Recency override: a fresh retrofit shows as old-provider→new-provider in
  // the 30d window, dragging the average below threshold for weeks until the
  // pre-retrofit obs age out. If the last 3 clean obs are all Starlink, trust
  // that. Only that direction: installs don't come out, so a run of another
  // provider after Starlink is the airline's data lagging, and must win on the
  // percentage like any other evidence.
  const streak = 3;
  if (n >= streak && obs.slice(0, streak).every((o) => o.has_starlink === 1)) {
    return {
      verdict: "Starlink",
      n,
      starlinkPct,
      reason: `last ${streak} consecutive obs all Starlink (retrofit transition)`,
      rule: "retrofit_streak",
    };
  }

  if (starlinkPct >= threshold) {
    return {
      verdict: "Starlink",
      n,
      starlinkPct,
      reason: `${starlinkObs}/${n} recent obs Starlink (${(starlinkPct * 100).toFixed(0)}%)`,
      rule: "majority_starlink",
    };
  }

  if (1 - starlinkPct >= threshold) {
    const providerCounts = new Map<string, number>();
    for (const o of obs) {
      if (o.has_starlink === 0) {
        providerCounts.set(o.wifi_provider, (providerCounts.get(o.wifi_provider) ?? 0) + 1);
      }
    }
    const mostCommon = [...providerCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "None";
    return {
      verdict: mostCommon,
      n,
      starlinkPct,
      reason: `${n - starlinkObs}/${n} recent obs NOT Starlink (${((1 - starlinkPct) * 100).toFixed(0)}%), provider: ${mostCommon}`,
      rule: "majority_other",
    };
  }

  return {
    verdict: null,
    n,
    starlinkPct,
    reason: `ambiguous: ${starlinkObs}/${n} Starlink recently — likely mid-retrofit or data noise`,
    rule: "ambiguous",
  };
}

/**
 * Installs don't come out. In Oct 2026 united.com's flight-status feed began
 * naming ViaSat/Thales on dozens of 737s that had read Starlink for weeks or
 * months (N34460 on UA304: Starlink every check Sep 28–Oct 6, then "Internet
 * by ViaSat"); the 30-day percentage settled 30+ of them negative and the
 * headline fell 619 → 600. So once a tail has an established Starlink history,
 * later readings from the same feed dispute it rather than overturn it.
 *
 * Established: 3 clean Starlink reads spanning 3 days — more than one
 * swap-misattributed flight, and met by every tail that flipped (the thinnest
 * had 4 reads over 4–9 days).
 */
const ESTABLISHED_STARLINK = { minObs: 3, minSpanSec: 3 * DAY_SEC };

/**
 * A disputed tail goes negative only on overwhelming, sustained evidence: no
 * Starlink read for a full trailing window up to our newest read of another
 * provider (never up to today: days without a check are no evidence), at least
 * 10 named other-provider reads since the last one, and no independent listing (community sheet,
 * seed, FlyerTalk) still saying Starlink. Anything short of that stays
 * Starlink for a manual correction. A listing keeps a hold; it never makes
 * one: once our reads have settled the tail off Starlink (the roster reads
 * 'negative'), the sheet listing it again is no new evidence, and a hold
 * made from it alone counted the tail on the sheet's word against a month
 * of our own reads, silently, as the hourly reconcile wrote it, and
 * announced discovery's next read of the old provider as a find. Sized on
 * the full log: the only two earlier Starlink→other tails (N15710, N34131:
 * Starlink reads on unlisted mainline tails) had 17 and 14 such reads and
 * still settle; the Oct-2026 burst peaked at 9 in its first 8 days.
 */
const SUSTAINED_OTHER = { quietSec: TRAILING_WINDOW_SEC, minOtherObs: 10 };

interface StarlinkHistory {
  starlinkObs: number;
  firstStarlinkAt: number;
  lastStarlinkAt: number;
  /** Named other-provider reads after the last Starlink one (united "None" excluded). */
  otherSince: number;
  /** The newest of those; null with none. */
  lastOtherAt: number | null;
  independentListing: boolean;
  /** The roster holds the tail 'negative': our reads already settled it off Starlink. */
  settledOff: boolean;
}

type HistoryRow = Omit<StarlinkHistory, "independentListing" | "settledOff"> & {
  tail_number: string;
};

function establishedStarlink(h: StarlinkHistory | null): h is StarlinkHistory {
  return (
    h !== null &&
    h.starlinkObs >= ESTABLISHED_STARLINK.minObs &&
    h.lastStarlinkAt - h.firstStarlinkAt >= ESTABLISHED_STARLINK.minSpanSec
  );
}

const SETTLED_OFF_WHERE = "starlink_status = 'negative'";

/** All-time Starlink history per tail over the rows the settle reads (clean,
 * tail-confirmed, the caller's sources and airline scope). */
function starlinkHistorySql(
  sources: readonly VerificationSource[],
  airline: AirlineFilter,
  tail?: string
): { sql: string; params: SqlParam[] } {
  const obs = withAirline(
    `SELECT tail_number, has_starlink, wifi_provider, checked_at FROM starlink_verification_log
     WHERE source IN (${placeholders(sources)}) AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
       ${tail === undefined ? "" : "AND tail_number = ?"}`,
    airline,
    "",
    tail === undefined ? [...sources] : [...sources, tail]
  );
  return {
    sql: `WITH obs AS (${obs.sql}),
      s AS (SELECT tail_number, COUNT(*) AS n, MIN(checked_at) AS first_at, MAX(checked_at) AS last_at
            FROM obs WHERE has_starlink = 1 GROUP BY tail_number)
      SELECT s.tail_number, s.n AS starlinkObs, s.first_at AS firstStarlinkAt,
             s.last_at AS lastStarlinkAt, COUNT(o.tail_number) AS otherSince,
             MAX(o.checked_at) AS lastOtherAt
      FROM s LEFT JOIN obs o ON o.tail_number = s.tail_number AND o.has_starlink = 0
        AND o.wifi_provider <> 'None' AND o.checked_at > s.last_at
      GROUP BY s.tail_number`,
    params: obs.params,
  };
}

const INDEPENDENT_LISTING_WHERE = independentListingSql();

function starlinkHistory(
  db: Database,
  tail: string,
  sources: readonly VerificationSource[],
  airline: AirlineFilter
): StarlinkHistory | null {
  const q = starlinkHistorySql(sources, airline, tail);
  const row = db.query(q.sql).get(...q.params) as HistoryRow | null;
  if (!row) return null;
  const listing = withAirline(
    `SELECT 1 FROM starlink_planes WHERE TailNumber = ? AND ${INDEPENDENT_LISTING_WHERE}`,
    airline,
    "",
    [tail]
  );
  const roster = withAirline(
    `SELECT 1 FROM united_fleet WHERE tail_number = ? AND ${SETTLED_OFF_WHERE}`,
    airline,
    "",
    [tail]
  );
  return {
    ...row,
    independentListing: db.query(listing.sql).get(...listing.params) != null,
    settledOff: db.query(roster.sql).get(...roster.params) != null,
  };
}

/**
 * The retrofit-sticky rule over a window settle: a non-Starlink or ambiguous
 * verdict on an established Starlink tail stays Starlink ("disputed") unless
 * SUSTAINED_OTHER holds. Insufficient and flap-only results pass through:
 * they carry no evidence either way.
 */
function holdEstablishedStarlink(
  c: WifiConsensus,
  history: () => StarlinkHistory | null
): WifiConsensus {
  if (c.rule !== "majority_other" && c.rule !== "ambiguous") return c;
  const h = history();
  if (!establishedStarlink(h)) return c;
  const sustained =
    (h.lastOtherAt ?? 0) - h.lastStarlinkAt >= SUSTAINED_OTHER.quietSec &&
    h.otherSince >= SUSTAINED_OTHER.minOtherObs &&
    (!h.independentListing || h.settledOff);
  if (sustained) {
    return {
      ...c,
      reason: `${c.reason}; sustained: ${h.otherSince} other reads since the last Starlink one, ${h.independentListing ? "settled off Starlink before the listing" : "no independent listing"}`,
      rule: c.verdict === null ? c.rule : "sustained_other",
    };
  }
  const since = new Date(h.firstStarlinkAt * 1000).toISOString().slice(0, 10);
  return {
    ...c,
    verdict: "Starlink",
    reason: `disputed: ${h.starlinkObs} Starlink reads since ${since} hold over ${c.reason}`,
    rule: "disputed_hold",
  };
}

/**
 * A settle of `window`, the tail's reads since the trailing window opened,
 * that days alone can't turn into "not Starlink". As a tail goes unread its
 * older reads leave the window, and a lone Starlink read among them, once it
 * is gone, leaves reads of another provider to win a share they didn't have.
 * So a verdict of another provider has to hold over the window as it stood at
 * our newest read too; otherwise that read's own answer stands.
 * `readsBetween` gives the clean reads from the first time up to the second.
 */
function settledByRead(
  window: ConsensusObservation[],
  windowOpened: number,
  windowDays: number,
  readsBetween: (from: number, to: number) => ConsensusObservation[],
  settle: (obs: ConsensusObservation[]) => WifiConsensus
): WifiConsensus {
  const settled = settle(window);
  const newest = window[0]?.checked_at;
  if (!namesOther(settled) || newest === undefined) return settled;
  const aged = readsBetween(newest - windowDays * DAY_SEC, windowOpened);
  if (!aged.some((o) => o.has_starlink === 1)) return settled;
  const asRead = settle([...window, ...aged]);
  return namesOther(asRead) ? settled : asRead;
}

const namesOther = (c: WifiConsensus) => c.verdict !== null && c.verdict !== "Starlink";

/**
 * Compute wifi consensus from recent CLEAN_OBSERVATION_WHERE log entries.
 * Returns verdict=null when n < minObs OR the split is in the ambiguous zone.
 */
export function computeWifiConsensus(
  db: Database,
  tailNumber: string,
  opts: {
    windowDays?: number;
    minObs?: number;
    threshold?: number;
    /** Default (display surfaces): all registry verifier sources. WRITE paths
     * must pass OBSERVED_WIFI_SOURCES so type-derived rows never gain
     * verified_wifi write authority. */
    sources?: readonly VerificationSource[];
    /** Scope the evidence rows to the reading tenant's airline(s). */
    airline?: AirlineFilter;
    now?: number;
    /** Leave a tail unsettled where the hourly sweep does (keptUnsettled), so
     * that a live lookup of its flight says what the count says. */
    asSwept?: boolean;
  } = {}
): WifiConsensus {
  const rule: ConsensusRule = {
    windowDays: opts.windowDays ?? DEFAULT_CONSENSUS_RULE.windowDays,
    minObs: opts.minObs ?? DEFAULT_CONSENSUS_RULE.minObs,
    threshold: opts.threshold ?? DEFAULT_CONSENSUS_RULE.threshold,
  };
  const sources = opts.sources ?? VERIFICATION_SOURCES;
  const now = opts.now ?? unixNow();
  const cutoff = now - rule.windowDays * DAY_SEC;
  const preService = preServiceReadSql(now);
  // Accepted sources derive from the registry (each enabled airline's
  // verifier backend), so AS/HA evidence weighs in — not just united rows.
  const since = (from: number) =>
    withAirline(
      `tail_number = ? AND source IN (${placeholders(sources)})
    AND checked_at >= ?
    AND ${CLEAN_OBSERVATION_WHERE}
    AND NOT ${preService.sql}`,
      opts.airline,
      "",
      [tailNumber, ...sources, from, ...preService.params]
    );
  const base = since(cutoff);
  const confirmedReads = (from: number, to: number | null) => {
    const q = since(from);
    return db
      .query(`SELECT has_starlink, wifi_provider, source, checked_at FROM starlink_verification_log
      WHERE ${q.sql} AND tail_confirmed = 1 ${to === null ? "" : "AND checked_at < ?"}
      ORDER BY checked_at DESC`)
      .all(...q.params, ...(to === null ? [] : [to])) as ConsensusObservation[];
  };

  let history: StarlinkHistory | null | undefined;
  const historyOf = () => {
    if (history === undefined) history = starlinkHistory(db, tailNumber, sources, opts.airline);
    return history;
  };
  // Primary: only tail_confirmed=1 (post-fix clean data)
  const confirmed = confirmedReads(cutoff, null);
  if (confirmed.length > 0) {
    const settled = settledByRead(confirmed, cutoff, rule.windowDays, confirmedReads, (reads) => {
      const obs = discountRegionalFlaps(
        reads,
        () => regionalFlapHolds(db, tailNumber, opts.airline),
        historyOf
      );
      if (obs === null) return NONE_ONLY_AFTER_STARLINK;
      return withFirstRead(
        holdEstablishedStarlink(settleConsensus(obs, rule), historyOf),
        obs,
        rule,
        now,
        () => firstReadFacts(db, tailNumber, opts.airline, now)
      );
    });
    if (settled.verdict === null || settled.verdict === "Starlink") return settled;
    if (outlistedNegatives(db, tailNumber).length > 0) {
      return { ...settled, verdict: null, reason: `read before the listing: ${settled.reason}` };
    }
    if (!opts.asSwept) return settled;
    const codes = airlineCodes(opts.airline);
    return keptUnsettled(db, now, tailNumber).some((r) => codes.includes(r.airline))
      ? { ...settled, verdict: null, reason: `kept unsettled: ${settled.reason}` }
      : settled;
  }

  // Grace fallback: if zero confirmed rows, read legacy NULL rows so display
  // counts (n, starlinkPct) aren't zero during the 30d transition. Legacy is
  // the contaminated set, so it MUST NOT produce a verdict — otherwise tails
  // reset to unknown get re-dragged to negative before clean data accumulates.
  const legacy = db
    .query(`SELECT has_starlink, wifi_provider FROM starlink_verification_log
      WHERE ${base.sql} AND tail_confirmed IS NULL ORDER BY checked_at DESC`)
    .all(...base.params) as ConsensusObservation[];
  if (legacy.length === 0) return settleConsensus([], rule);
  const n = legacy.length;
  return {
    verdict: null,
    n,
    starlinkPct: legacy.filter((o) => o.has_starlink === 1).length / n,
    reason: `legacy obs only (${n} pre-tail_confirmed rows) — display-only, not settling`,
    rule: "legacy_only",
  };
}

/**
 * How old the newest good sheet import may be for its rows to count as the
 * sheet listing a tail now. The import runs hourly and a refused read keeps
 * the old rows, so past this a row says what the sheet said then, not that it
 * still does.
 */
export const SHEET_LISTING_CURRENT_SECS = 6 * 3600;

const sheetFed = (code: string) => AIRLINES[code]?.lastUpdatedOwner === "sheet-scrape";

/** The airline's sheet import last succeeded inside SHEET_LISTING_CURRENT_SECS. */
function sheetImportCurrent(db: Database, airline: string, now: number): boolean {
  const last = readSourceState(db, "sheet_scrape", airline)?.lastSuccessAt ?? null;
  return last !== null && last / 1000 > now - SHEET_LISTING_CURRENT_SECS;
}

/** One sheet row is the sheet listing its tail now: the import is current
 * and the row's tab was read by it, not held. Rows are written with fleet
 * `?? "express"`; an older NULL reads the same. */
function sheetRowCurrent(
  importCurrent: boolean,
  held: ReadonlySet<string>,
  row: { sheet_gid: string | null; fleet: string | null }
): boolean {
  return importCurrent && !held.has(sheetTabKey(row.fleet ?? "express", row.sheet_gid ?? ""));
}

/** What the first-read rule needs to know of a tail beyond its reads. */
interface FirstReadFacts {
  /** The community sheet's own row lists the tail with Starlink. A row our
   * discovery or a type rule wrote is our own word, not the sheet's. */
  sheetRow: boolean;
  /** That row is from a current import that read its tab. */
  importCurrent: boolean;
  /** The tail is counted already, on a first read (its stamp) or on the
   * listing itself. */
  standing: boolean;
}

/** The tail's listing counts it, for good (lastingEquippedSql). */
const listingCounts = (db: Database, tail: string, airline: string): boolean =>
  db
    .query(
      `SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND sp.airline = ? AND ${lastingEquippedSql("sp")}`
    )
    .get(tail, airline) != null;

const NO_FIRST_READ_FACTS: FirstReadFacts = {
  sheetRow: false,
  importCurrent: false,
  standing: false,
};

function firstReadFacts(
  db: Database,
  tail: string,
  airline: AirlineFilter,
  now: number
): FirstReadFacts {
  for (const code of airlineCodes(airline)) {
    if (!sheetFed(code)) continue;
    const row = db
      .query(
        `SELECT sp.sheet_gid, sp.fleet,
                (SELECT uf.first_read_counted_at FROM united_fleet uf
                 WHERE uf.tail_number = sp.TailNumber AND uf.airline = sp.airline) AS stamp
         FROM starlink_planes sp
         WHERE sp.TailNumber = ? AND sp.airline = ? AND ${independentListingSql("sp")}`
      )
      .get(tail, code) as {
      sheet_gid: string | null;
      fleet: string | null;
      stamp: number | null;
    } | null;
    if (row) {
      return {
        sheetRow: true,
        importCurrent: sheetRowCurrent(
          sheetImportCurrent(db, code, now),
          sheetHeldTabs(db, code),
          row
        ),
        standing: row.stamp !== null || listingCounts(db, tail, code),
      };
    }
  }
  return NO_FIRST_READ_FACTS;
}

/**
 * The ordinary settle with the first-read rule laid over it (first-read.ts).
 * `facts` is asked last and only when the reads already have the shape.
 *
 * Making a count takes a current import and a fresh read. Keeping one takes
 * neither: a stale import is not the sheet withdrawing the row (the import
 * was down for three weeks from 27 Oct 2026), so a standing count is judged
 * on the row as last read. Without this a second Starlink read during an
 * outage fell through to the ordinary rule, which older reads of another
 * provider still outvoted, and the count was taken back by a read that
 * agreed with it. A listing that counted before our first Starlink read of the
 * tail is kept the same way: left to its age, that read took the tail off the
 * count three days later with no newer one behind it.
 */
function withFirstRead(
  settled: WifiConsensus,
  obs: ConsensusObservation[],
  rule: ConsensusRule,
  now: number | null,
  facts: () => FirstReadFacts
): WifiConsensus {
  const ordinary = (o: ConsensusObservation[]) => settleConsensus(o, rule);
  if (!firstReadDecision(obs, true, settled.verdict, ordinary)) return settled;
  const f = facts();
  const readAt = obs[0]?.checked_at;
  const d = firstReadDecision(
    obs,
    f.sheetRow && (f.importCurrent || f.standing),
    settled.verdict,
    ordinary,
    f.standing || now === null || readAt === undefined ? null : now - readAt
  );
  if (!d) return settled;
  return { ...settled, verdict: d.verdict, reason: d.reason, rule: d.rule };
}

/**
 * The one rule a backtest replays: a tail's clean, tail-confirmed reads in
 * the trailing window (newest first) and whether the sheet lists it, to the
 * verdict and the rule that gave it. No database, no clock: the age of the
 * newest read is the caller's to give. It leaves out only the hold on
 * established tails (three Starlink reads over three days), which no tail on
 * its first reads can meet.
 */
export function settleReads(
  obs: Array<{ has_starlink: number; wifi_provider: string }>,
  sheetLists: boolean,
  newestReadAgeSecs: number | null = null
): WifiConsensus {
  const settled = settleConsensus(obs, DEFAULT_CONSENSUS_RULE);
  const d = firstReadDecision(
    obs,
    sheetLists,
    settled.verdict,
    (o) => settleConsensus(o, DEFAULT_CONSENSUS_RULE),
    newestReadAgeSecs
  );
  return d ? { ...settled, verdict: d.verdict, reason: d.reason, rule: d.rule } : settled;
}

export interface FirstReadEvent {
  tail: string;
  airline: string;
  outcome: "counted" | "confirmed" | "taken_back";
  reason: "first_read" | "second_read" | FirstReadTakeBackReason;
}

function emitFirstRead(e: FirstReadEvent, path: "verifier" | "reconcile"): void {
  metrics.increment(COUNTERS.FIRST_READ_COUNT, {
    outcome: e.outcome,
    reason: e.reason,
    path,
    airline: normalizeAirlineTag(e.airline),
  });
}

const isFirstReadRule = (rule: string | undefined): rule is FirstReadRule =>
  rule === "first_read" || rule === "first_read_taken_back";

/**
 * The one writer of a first-read count, called with a tail's consensus every
 * time one is computed for writing (a check's settle, the hourly reconcile).
 *
 * Making the count: the roster's stale 'negative' drops to 'unknown' and the
 * listing's other-provider verdict is cleared, so the listing is what counts
 * the tail (sql/equipped.ts evidence 5, "listed"), and the read is stamped.
 * Nothing is marked confirmed or verified. A hangar note that still holds the
 * listing is the sheet saying the jet is in for its fit: no count is made.
 * Discovery's turn for the tail is moved up to a day after the read, so the
 * second read comes on the daily pace whichever job made the first: left to
 * the verifier's two-to-four-day pace it came at 49 hours and the tail
 * settled at 99. The turn only ever moves earlier, and it is the same check
 * sooner: it claims its slot from the check budget like any other.
 *
 * Ending it, on a tail that carries the stamp: an ordinary Starlink verdict
 * confirms it; a verdict of another provider takes it back when our newest
 * read names another provider or the sheet's row is gone, and writes that
 * provider to the listing and the roster so the sheet's row cannot keep the
 * tail counted. So does a verdict of no Wi-Fi: the settle reaches it only on
 * reads it no longer drops as the regional flap, and its writer puts None on
 * the listing either way. A verdict of another provider with the row still
 * there and our newest read Starlink is the ordinary rule's older reads
 * outvoting it, no reason a reader could be told: the count stands.
 */
export function applyFirstRead(
  db: Database,
  tail: string,
  airline: string,
  consensus: WifiConsensus,
  path: "verifier" | "reconcile",
  now = unixNow()
): FirstReadEvent | null {
  const row = db
    .query(
      "SELECT starlink_status, fleet, airline, first_read_counted_at FROM united_fleet WHERE tail_number = ? AND airline = ?"
    )
    .get(tail, airline) as {
    starlink_status: string | null;
    fleet: string | null;
    airline: string | null;
    first_read_counted_at: number | null;
  } | null;
  if (!row) return null;
  const standing = row.first_read_counted_at !== null;
  let event: FirstReadEvent | null = null;
  if (consensus.rule === "first_read") {
    if (standing || listingCounts(db, tail, airline)) return null;
    const noteHolds = db.query(`SELECT ${modHoldSql("?1", "?2")} AS held`).get(tail, airline) as {
      held: number;
    };
    if (noteHolds.held) return null;
    const readAt = (
      db
        .query(
          `SELECT MAX(checked_at) AS at FROM starlink_verification_log
           WHERE tail_number = ? AND airline = ? AND tail_confirmed = 1 AND has_starlink = 1
             AND ${CLEAN_OBSERVATION_WHERE}`
        )
        .get(tail, airline) as { at: number | null }
    ).at;
    db.transaction(() => {
      db.query(
        `UPDATE starlink_planes SET verified_wifi = NULL, verified_at = ?, starlink_settled_at = NULL
         WHERE TailNumber = ? AND airline = ? AND verified_wifi IS NOT NULL`
      ).run(now, tail, airline);
      if (row.starlink_status === "negative") {
        db.query(
          `UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL
           WHERE tail_number = ? AND airline = ?`
        ).run(tail, airline);
      }
      if (!listingCounts(db, tail, airline)) return;
      const stamp = readAt ?? now;
      db.query(
        `UPDATE united_fleet
         SET first_read_counted_at = ?, first_read_taken_back_at = NULL,
             first_read_taken_back_reason = NULL,
             next_check_after = MIN(COALESCE(next_check_after, 0), ?)
         WHERE tail_number = ? AND airline = ?`
      ).run(stamp, stamp + AWAITING_SETTLE_RECHECK_SECS, tail, airline);
      event = { tail, airline, outcome: "counted", reason: "first_read" };
    })();
    if (row.starlink_status === "negative") emitFleetStatusChange(row, "unknown");
  } else if (standing) {
    if (consensus.verdict === "Starlink") {
      db.query(
        "UPDATE united_fleet SET first_read_counted_at = NULL WHERE tail_number = ? AND airline = ?"
      ).run(tail, airline);
      event = { tail, airline, outcome: "confirmed", reason: "second_read" };
    } else if (consensus.verdict !== null) {
      const provider = consensus.verdict;
      const sheetRow =
        db
          .query(
            `SELECT 1 FROM starlink_planes WHERE TailNumber = ? AND airline = ? AND ${INDEPENDENT_LISTING_WHERE}`
          )
          .get(tail, airline) != null;
      const newest = db
        .query(
          `SELECT has_starlink FROM starlink_verification_log
           WHERE tail_number = ? AND airline = ? AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
             AND NOT (has_starlink = 0 AND COALESCE(TRIM(wifi_provider), '') IN ('', 'None'))
           ORDER BY checked_at DESC, id DESC LIMIT 1`
        )
        .get(tail, airline) as { has_starlink: number } | null;
      const readOther = newest != null && newest.has_starlink !== 1;
      // A settle on no Wi-Fi ends the count whatever the newest named read
      // says: its writer puts None on the listing. Left standing, the stamp
      // would date a later count by this old read.
      const noWifi = /^(none)?$/i.test(provider.trim());
      if (sheetRow && !readOther && !noWifi) return null;
      const reason: FirstReadTakeBackReason = readOther
        ? "other_provider"
        : sheetRow
          ? "no_wifi"
          : "sheet_delisted";
      db.transaction(() => {
        db.query(
          "UPDATE starlink_planes SET verified_wifi = ?, verified_at = ?, starlink_settled_at = NULL WHERE TailNumber = ? AND airline = ?"
        ).run(provider, now, tail, airline);
        db.query(
          `UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = ?, verified_at = ?,
                  first_read_counted_at = NULL, first_read_taken_back_at = ?,
                  first_read_taken_back_reason = ?
           WHERE tail_number = ? AND airline = ?`
        ).run(provider, now, now, reason, tail, airline);
      })();
      emitFleetStatusChange(row, "negative");
      event = { tail, airline, outcome: "taken_back", reason };
    }
  }
  if (!event) return null;
  emitFirstRead(event, path);
  info(`FIRST READ: ${tail} ${event.outcome} (${event.reason}; ${consensus.reason})`);
  return event;
}

/**
 * First-read counts whose sheet row is gone: the sheet took the listing back
 * before our checks settled the tail. With no listing nothing counts the
 * tail, so only the stamp is closed; the roster stays 'unknown' and the next
 * read decides. A stale import is not a withdrawal and closes nothing.
 */
function closeDelistedFirstReads(db: Database, now: number): FirstReadEvent[] {
  const gone = db
    .query(
      `SELECT uf.tail_number AS tail, uf.airline FROM united_fleet uf
       WHERE uf.first_read_counted_at IS NOT NULL AND uf.airline IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM starlink_planes sp
           WHERE sp.TailNumber = uf.tail_number AND sp.airline = uf.airline
             AND ${independentListingSql("sp")}
         )`
    )
    .all() as Array<{ tail: string; airline: string }>;
  const events = gone
    .filter((g) => sheetFed(g.airline) && sheetImportCurrent(db, g.airline, now))
    .map((g): FirstReadEvent => ({ ...g, outcome: "taken_back", reason: "sheet_delisted" }));
  const close = db.query(
    `UPDATE united_fleet SET first_read_counted_at = NULL, first_read_taken_back_at = ?,
            first_read_taken_back_reason = 'sheet_delisted'
     WHERE tail_number = ? AND airline = ?`
  );
  for (const e of events) {
    close.run(now, e.tail, e.airline);
    emitFirstRead(e, "reconcile");
    info(`FIRST READ: ${e.tail} taken_back (sheet_delisted)`);
  }
  return events;
}

export function consensusToFleetStatus(verdict: string | null): StarlinkStatus | null {
  return verdict === null ? null : verdict === "Starlink" ? "confirmed" : "negative";
}

/**
 * On the first confirmed tail of an aircraft family, pull every negative
 * sibling forward in the discovery queue. Returns the number of tails bumped
 * (0 when not first-of-family). Priority 0.9 keeps user-triggered bumps (1.0)
 * ahead of a large cascade.
 */
export function cascadeSubfleetDiscovery(
  db: Database,
  confirmedTail: string,
  aircraftType: string | null,
  airline: string
): number {
  const family = normalizeAircraftType(aircraftType);
  if (family === "unknown" || family === "other") return 0;

  const peers = db
    .query(
      "SELECT tail_number, aircraft_type, starlink_status FROM united_fleet WHERE airline = ? AND tail_number != ?"
    )
    .all(airline, confirmedTail) as Array<{
    tail_number: string;
    aircraft_type: string | null;
    starlink_status: string;
  }>;
  const sameFamily = peers.filter((p) => normalizeAircraftType(p.aircraft_type) === family);
  if (sameFamily.some((p) => p.starlink_status === "confirmed")) return 0;

  const toBump = sameFamily
    .filter((p) => p.starlink_status === "negative")
    .map((p) => p.tail_number);
  if (toBump.length === 0) return 0;

  const now = unixNow();
  db.query(
    `UPDATE united_fleet
     SET next_check_after = MIN(next_check_after, ?),
         discovery_priority = MAX(discovery_priority, 0.9)
     WHERE tail_number IN (${placeholders(toBump)})`
  ).run(now, ...toBump);
  return toBump.length;
}

/**
 * Bump discovery priority so a tail is re-checked on the next fleet-discovery
 * cycle. Idempotent: only bumps if not already due.
 */
export function bumpDiscoveryPriority(
  db: Database,
  tailNumber: string,
  airline?: AirlineFilter
): void {
  const now = unixNow();
  try {
    const q = withAirline(
      `UPDATE united_fleet
      SET next_check_after = ?, discovery_priority = 1.0
      WHERE tail_number = ? AND next_check_after > ?`,
      airline,
      "",
      [now, tailNumber, now]
    );
    db.query(q.sql).run(...q.params);
  } catch {
    // best-effort signal; readonly DBs (tests, MCP snapshot) just skip
  }
}

/**
 * bumpDiscoveryPriority for a tail a page, feed or flight lookup named
 * (resolveTailVerdict), unless the newest check of the tail on the airline's
 * site, by either job, failed within the day. That failure set discovery's
 * back-off (an hour, doubling, at most a day: updateFleetVerificationResult),
 * and a request in between brought it back to the next tick, where the flight
 * lookup gave the same departure and the check failed the same way. A failed
 * check moves neither the roster's status nor its verified_at, so the request
 * that queued the tail before the check still queues it after.
 * N13954, 18 Dec 2026: discovery found N29984 on UA3818, a calendar feed for
 * UA32 named N13954 23 seconds later, and the next tick read the UA3818 page
 * again. A clean reading is no bar: the hour after one is takeTurnFromSameLook's.
 *
 * While united.com refuses us nothing is queued: no check would follow, and
 * every request naming the tail would only set off another flight lookup.
 */
export function requeueNamedTail(
  db: Database,
  tailNumber: string,
  airline?: AirlineFilter,
  now = unixNow()
): void {
  if (unitedRefusesUs(db, now * 1000)) return;
  const newest = db
    .query(
      `SELECT checked_at, (${CLEAN_OBSERVATION_WHERE}) AS clean FROM starlink_verification_log
       WHERE tail_number = ? ORDER BY checked_at DESC, id DESC LIMIT 1`
    )
    .get(tailNumber) as { checked_at: number; clean: number } | null;
  if (newest && !newest.clean && newest.checked_at > now - DAY_SEC) return;
  bumpDiscoveryPriority(db, tailNumber, airline);
}

/** Registrations move between carriers, so a listing is keyed by (tail, airline).
 * verified_at moves on every settle, a re-read of the same value included;
 * starlink_settled_at moves only when the listing turns Starlink, so it is
 * the moment our checks settled on Starlink (the feed's date for the entry).
 * A settle on Starlink makes our own fit-line listing discovery's
 * (fitLineToDiscoverySql). */
export function updateVerifiedWifi(
  db: Database,
  tailNumber: string,
  airline: string,
  verifiedWifi: string | null
): void {
  db.query(
    `UPDATE starlink_planes
     SET starlink_settled_at = CASE
           WHEN ?1 IS NOT 'Starlink' THEN NULL
           WHEN verified_wifi IS 'Starlink' THEN starlink_settled_at
           ELSE ?2 END,
         verified_wifi = ?1, verified_at = ?2,
         ${fitLineToDiscoverySql("?1")}
     WHERE TailNumber = ?3 AND airline = ?4`
  ).run(verifiedWifi, unixNow(), tailNumber, airline);
}

/** One aircraft family the type rule names as equipped, beside the airline's
 * own count of it. */
export interface TypeRuleCount {
  family: string;
  /** Roster tails of the family the rule names as equipped. */
  roster: number;
  /** The airline's own connected count and the chart's date; null where no
   * chart can be read today, with the reason in `unchecked`. */
  chart: { owner: string; connected: number; total: number; asOf: string } | null;
  unchecked: string | null;
  /** The roster holds more of the family than the airline counts connected. */
  over: boolean;
}

/**
 * The type rule counts every roster tail of a type with no Wi-Fi read of its
 * own, on the airline's word that the whole type is done, and that word comes
 * with a figure: Alaska's chart says 93 of its E175s are connected. Where our
 * roster holds more of the type than that figure (a new delivery, a misfiled
 * or stored jet), the rule can't tell which of ours the airline left out, so
 * it names none it hasn't named already; the rest wait unconfirmed, as
 * settleOfficiallyCompleteType holds a complete type. The roster is every row
 * the rule would name, sighting-only ones included, since it names those too;
 * not programmeRoster. A family with no chart that can be read today (none
 * published, no line for the type, undated, past its age bound) keeps the
 * rule as it was, and says why in `unchecked`. Families no airline charts
 * (Qatar's) are left out. The headline's check of the chart against the
 * fleet list (chartRosterProblem) is not applied: a roster grown past the
 * chart is the case this is here to catch.
 */
export function typeRuleCounts(db: Database, airline: string, today = utcDay()): TypeRuleCount[] {
  const rule = AIRLINES[airline as AirlineCode]?.typeDeterministicWifi;
  if (!rule) return [];
  const rows = db
    .query(
      "SELECT tail_number, aircraft_type FROM united_fleet WHERE airline = ? AND aircraft_type IS NOT NULL"
    )
    .all(airline) as Array<{ tail_number: string; aircraft_type: string }>;
  const roster = new Map<string, number>();
  for (const r of rows) {
    if (rule(r.aircraft_type, r.tail_number) !== "confirmed") continue;
    const family = normalizeAircraftType(r.aircraft_type);
    roster.set(family, (roster.get(family) ?? 0) + 1);
  }
  const charts = new Map<string, ChartRead>();
  const out: TypeRuleCount[] = [];
  for (const [family, n] of roster) {
    const owner = chartOwnerOf(airline, family);
    if (!owner) continue;
    let read = charts.get(owner);
    if (!read) {
      read = chartFromRows(getFleetProgress(db, owner), today);
      charts.set(owner, read);
    }
    const line = read.chart?.types.find((t) => t.family === family);
    if (!read.chart || !line) {
      out.push({
        family,
        roster: n,
        chart: null,
        unchecked: read.problem
          ? `${owner} chart refused (${read.problem.reason}): ${read.problem.detail}`
          : read.chart
            ? `no ${family} line on ${owner}'s chart`
            : `no ${owner} chart stored`,
        over: false,
      });
      continue;
    }
    out.push({
      family,
      roster: n,
      chart: { owner, connected: line.connected, total: line.total, asOf: read.chart.asOf },
      unchecked: null,
      over: n > line.connected,
    });
  }
  return out;
}

/**
 * The families the type rule names of which "every one has Starlink" can't be
 * said today: our roster holds more than the airline counts connected, or its
 * own chart has some still to do. Both come with a new delivery.
 */
export function unfinishedRuleTypes(db: Database, airlines: readonly string[]): string[] {
  return airlines.flatMap((a) =>
    typeRuleCounts(db, a)
      .filter(isUnfinishedType)
      .map((c) => c.family)
  );
}

export const isUnfinishedType = (c: TypeRuleCount): boolean =>
  c.over || (c.chart !== null && c.chart.connected < c.chart.total);

export function reconcileTypeDeterministicFleets(db: Database): number {
  let total = 0;
  for (const a of enabledAirlines()) {
    if (!a.typeDeterministicWifi) continue;
    const counts = typeRuleCounts(db, a.code);
    for (const c of counts) {
      if (c.chart) {
        metrics.gauge(GAUGES.TYPE_RULE_OVER_CHART, Math.max(0, c.roster - c.chart.connected), {
          aircraft_type: normalizeAircraftType(c.family),
          airline: normalizeAirlineTag(a.code),
        });
      } else {
        info(
          `Type rule: ${a.code} ${c.family} counted without the airline's figure: ${c.unchecked}`
        );
      }
    }
    const overChart = new Set(counts.filter((c) => c.over).map((c) => c.family));
    const waiting = new Map<string, string[]>();
    const rows = db
      .query(
        "SELECT tail_number, aircraft_type, starlink_status, fleet, airline FROM united_fleet WHERE airline = ? AND aircraft_type IS NOT NULL"
      )
      .all(a.code) as Array<{
      tail_number: string;
      aircraft_type: string;
      starlink_status: string | null;
      fleet: string | null;
      airline: string | null;
    }>;
    // Deliberately does NOT stamp united_fleet.verified_at: a type-rule
    // settle is not a per-tail verification, and the verifier queue serves
    // NULL verified_at first so these tails get real checks promptly.
    const update = db.query(
      "UPDATE united_fleet SET starlink_status = ? WHERE tail_number = ? AND airline = ?"
    );
    // A tail the rule names as an exception ("unknown") must not stay listed:
    // a listing is what every count reads as equipped. Whatever wrote the
    // listing, the named exception outranks it; nothing observes these tails.
    const unsettle = db.query(
      "UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL, verified_at = NULL WHERE tail_number = ? AND airline = ?"
    );
    const unlist = db.query("DELETE FROM starlink_planes WHERE TailNumber = ? AND airline = ?");
    let changed = 0;
    const apply = db.transaction(
      (pending: Array<(typeof rows)[number] & { next: StarlinkStatus }>) => {
        for (const r of pending) {
          if (r.next === "unknown") {
            const unlisted = unlist.run(r.tail_number, a.code).changes;
            if (unlisted > 0) noteListingsDropped(db, a.code, [r.tail_number]);
            if (r.starlink_status !== "unknown") {
              unsettle.run(r.tail_number, a.code);
              emitFleetStatusChange(r, "unknown");
            }
            if (unlisted > 0 || r.starlink_status !== "unknown") changed++;
            continue;
          }
          update.run(r.next, r.tail_number, a.code);
          emitFleetStatusChange(r, r.next);
          if (r.next === "confirmed") {
            addDiscoveredStarlinkPlane(
              db,
              r.tail_number,
              r.aircraft_type,
              "Starlink",
              a.name,
              r.fleet ?? "mainline",
              { airline: a.code, evidence: "type_rule" }
            );
          }
          changed++;
        }
      }
    );
    apply(
      rows.flatMap((r): Array<(typeof rows)[number] & { next: StarlinkStatus }> => {
        const next = a.typeDeterministicWifi?.(r.aircraft_type, r.tail_number) ?? null;
        // A held-back tail is always passed on: its status may already read
        // "unknown" while a listing from before the exception still stands.
        if (next === "unknown") return [{ ...r, next }];
        if (next === "confirmed" && overChart.has(normalizeAircraftType(r.aircraft_type))) {
          if (r.starlink_status !== "confirmed") {
            const family = normalizeAircraftType(r.aircraft_type);
            waiting.set(family, [...(waiting.get(family) ?? []), r.tail_number]);
          }
          return [];
        }
        return next === null || next === r.starlink_status ? [] : [{ ...r, next }];
      })
    );
    for (const c of counts) {
      if (!c.over || !c.chart) continue;
      const tails = waiting.get(c.family) ?? [];
      warn(
        `Type rule: ${a.code} ${c.family} roster ${c.roster} is over ${c.chart.owner}'s chart (${c.chart.connected} connected, ${c.chart.asOf}); ${tails.length} tails wait unconfirmed${tails.length > 0 ? `: ${tails.slice(0, 10).join(", ")}${tails.length > 10 ? ` and ${tails.length - 10} more` : ""}` : ""}`
      );
    }
    if (changed > 0) info(`Type-deterministic reconcile: ${a.code} ${changed} tails updated`);
    total += changed;
  }
  return total;
}

/** Equipped listings per aircraft family for one airline. */
export function equippedCountByFamily(db: Database, airline: string): Map<string, number> {
  const rows = db
    .query(
      `SELECT sp.aircraft FROM starlink_planes sp WHERE sp.airline = ? AND ${equippedSql("sp")}`
    )
    .all(airline) as Array<{ aircraft: string | null }>;
  const counts = new Map<string, number>();
  for (const r of rows) {
    const family = normalizeAircraftType(r.aircraft);
    counts.set(family, (counts.get(family) ?? 0) + 1);
  }
  return counts;
}

export interface OfficialTypeSettle {
  roster: number;
  settled: number;
  /** Why nothing was written, when nothing was. */
  skipped: "no_roster" | "roster_exceeds_official" | null;
}

/**
 * The airline says every one of a type is connected: list each roster tail of
 * that family as a type-rule Starlink plane. Refused when our roster holds
 * more of the type than the airline counts — then some of ours (new
 * deliveries, a misfiled tail) are outside its "all", and naming every one
 * would invent equipped aircraft. A verifier 'negative' is never overridden.
 */
export function settleOfficiallyCompleteType(
  db: Database,
  airline: string,
  family: string,
  officialConnected: number
): OfficialTypeSettle {
  const rows = (
    db
      .query(
        "SELECT tail_number, aircraft_type, starlink_status, fleet, airline FROM united_fleet WHERE airline = ? AND aircraft_type IS NOT NULL"
      )
      .all(airline) as Array<{
      tail_number: string;
      aircraft_type: string;
      starlink_status: string | null;
      fleet: string | null;
      airline: string | null;
    }>
  ).filter((r) => normalizeAircraftType(r.aircraft_type) === family);
  if (rows.length === 0) return { roster: 0, settled: 0, skipped: "no_roster" };
  if (rows.length > officialConnected) {
    return { roster: rows.length, settled: 0, skipped: "roster_exceeds_official" };
  }
  const name = AIRLINES[airline as AirlineCode]?.name ?? airline;
  const update = db.query(
    "UPDATE united_fleet SET starlink_status = 'confirmed' WHERE tail_number = ? AND airline = ?"
  );
  let settled = 0;
  db.transaction(() => {
    for (const r of rows) {
      if (r.starlink_status === "negative") continue;
      if (r.starlink_status !== "confirmed") {
        update.run(r.tail_number, airline);
        emitFleetStatusChange(r, "confirmed");
        settled++;
      }
      addDiscoveredStarlinkPlane(
        db,
        r.tail_number,
        r.aircraft_type,
        "Starlink",
        name,
        r.fleet ?? "mainline",
        { airline, evidence: "type_rule" }
      );
    }
  })();
  return { roster: rows.length, settled, skipped: null };
}

/**
 * Reconciliation sweep — recompute consensus for every sheet-listed tail with
 * ≥2 tail_confirmed obs and heal any drift between the log and verified_wifi.
 *
 * Write-triggered consensus (verifier check, swap-capture) is the primary path
 * but it only fires on new writes. This catches rows that crossed the threshold
 * before a fix deployed, or any other path that adds obs without triggering
 * consensus. Runs with the hourly sync — cheap enough to be the safety net.
 */
export function reconcileConsensus(
  db: Database,
  now = unixNow(),
  /** Filled with the first-read counts this sweep made, confirmed or took back. */
  firstReads: FirstReadEvent[] = []
): number {
  const airlines = (
    db.query("SELECT DISTINCT airline FROM starlink_planes").values() as [string][]
  ).map(([a]) => a);
  firstReads.push(...closeDelistedFirstReads(db, now));
  settleListings(db, now);
  const retrofits = [
    ...new Map(keptUnsettled(db, now).map((r) => [`${r.airline} ${r.tail_number}`, r])).values(),
  ];
  const outlisted = outlistedNegatives(db);
  let healed = 0;
  for (const airline of airlines) {
    const skip = new Set(
      [...retrofits, ...outlisted].filter((r) => r.airline === airline).map((r) => r.tail_number)
    );
    healed += reconcileAirlineConsensus(db, airline, now, skip, firstReads);
  }
  healed += demoteNegatives(db, retrofits, now);
  healed += demoteNegatives(db, outlisted, now, { requeue: false });
  return healed + demoteNegatives(db, preServiceNegatives(db, now), now, { requeue: false });
}

/**
 * computeWifiConsensus for every listed tail of one airline from one read of
 * its window, evidence scoped to that airline. Write authority is
 * observed-wifi sources only: type-derived rows (alaska wifi = type
 * inference) must not flip verified_wifi from here. A tail with no confirmed
 * row in the window would fall back to legacy rows, which never settle, and
 * minObs already demands two confirmed rows, so only tails with window rows
 * are candidates.
 */
function reconcileAirlineConsensus(
  db: Database,
  airline: string,
  now: number,
  skip: ReadonlySet<string>,
  firstReads: FirstReadEvent[]
): number {
  const rule = DEFAULT_CONSENSUS_RULE;
  const obsByTail = new Map<string, ConsensusObservation[]>();
  const preService = preServiceReadSql(now);
  const reads = (where: string, params: SqlParam[]) =>
    db
      .query(
        `SELECT tail_number, has_starlink, wifi_provider, source, checked_at
       FROM starlink_verification_log
       WHERE airline = ? AND tail_confirmed = 1 AND source IN (${placeholders(OBSERVED_WIFI_SOURCES)})
         AND ${CLEAN_OBSERVATION_WHERE} AND NOT ${preService.sql} AND ${where}
       ORDER BY tail_number, checked_at DESC`
      )
      .all(airline, ...OBSERVED_WIFI_SOURCES, ...preService.params, ...params) as Array<
      ConsensusObservation & { tail_number: string }
    >;
  const cutoff = now - rule.windowDays * DAY_SEC;
  const rows = reads("checked_at >= ?", [cutoff]);
  for (const { tail_number, ...o } of rows) {
    const list = obsByTail.get(tail_number);
    if (list) list.push(o);
    else obsByTail.set(tail_number, [o]);
  }
  const listed = db
    .query(
      `SELECT TailNumber AS tail, verified_wifi AS current, verified_at AS current_at,
              (${INDEPENDENT_LISTING_WHERE}) AS sheet_row, sheet_gid, fleet
       FROM starlink_planes WHERE airline = ?`
    )
    .all(airline) as Array<{
    tail: string;
    current: string | null;
    current_at: number | null;
    sheet_row: number;
    sheet_gid: string | null;
    fleet: string | null;
  }>;
  const sheetCurrent = sheetFed(airline) && sheetImportCurrent(db, airline, now);
  const heldTabs = sheetCurrent ? sheetHeldTabs(db, airline) : new Set<string>();
  const stamped = new Set(
    (
      db
        .query(
          "SELECT tail_number FROM united_fleet WHERE airline = ? AND first_read_counted_at IS NOT NULL"
        )
        .values(airline) as [string][]
    ).map(([t]) => t)
  );

  let histories: Map<string, StarlinkHistory> | null = null;
  const historyOf = (tail: string): StarlinkHistory | null => {
    histories ??= airlineStarlinkHistories(db, airline);
    return histories.get(tail) ?? null;
  };

  let disputed = 0;
  // Every first-read verdict, and every verdict on a tail that carries the
  // stamp, goes to applyFirstRead: it makes, confirms or takes back the count.
  const firstRead: Array<{ tail: string; settled: WifiConsensus }> = [];
  const heal = listed.flatMap(({ tail, current, current_at, sheet_row, sheet_gid, fleet }) => {
    const window = obsByTail.get(tail);
    if (!window) return [];
    const settled = settledByRead(
      window,
      cutoff,
      rule.windowDays,
      (from, to) =>
        reads("tail_number = ? AND checked_at >= ? AND checked_at < ?", [tail, from, to]),
      (seen) => {
        const obs = discountRegionalFlaps(
          seen,
          () => regionalFlapHolds(db, tail, airline),
          () => historyOf(tail)
        );
        if (obs === null) return NONE_ONLY_AFTER_STARLINK;
        return withFirstRead(
          holdEstablishedStarlink(settleConsensus(obs, rule), () => historyOf(tail)),
          obs,
          rule,
          now,
          () => ({
            sheetRow: sheet_row === 1,
            importCurrent: sheetRowCurrent(sheetCurrent, heldTabs, { sheet_gid, fleet }),
            standing: stamped.has(tail) || listingCounts(db, tail, airline),
          })
        );
      }
    );
    if (settled === NONE_ONLY_AFTER_STARLINK) return [];
    if (settled.rule === "disputed_hold") disputed++;
    const { verdict } = settled;
    // A retrofit being demoted this sweep must not be re-settled negative by it.
    if (verdict !== null && verdict !== "Starlink" && skip.has(tail)) return [];
    if (isFirstReadRule(settled.rule) || stamped.has(tail)) firstRead.push({ tail, settled });
    if (verdict === null || verdict === current) return [];
    return [{ tail, current, current_at, verdict, settled }];
  });

  // The fleet row follows the listing here, as syncSpreadsheetToFleet would on
  // the next scrape, so a re-settle reaches the headline in one sweep. Tails
  // being demoted this sweep are left to demoteNegatives.
  const fleetRow = db.query(
    "SELECT starlink_status, fleet, airline FROM united_fleet WHERE tail_number = ? AND airline = ?"
  );
  const setFleet = db.query(
    "UPDATE united_fleet SET starlink_status = ?, verified_wifi = ? WHERE tail_number = ? AND airline = ?"
  );
  db.transaction(() => {
    for (const f of firstRead) {
      const event = applyFirstRead(db, f.tail, airline, f.settled, "reconcile", now);
      if (event) firstReads.push(event);
    }
    for (const h of heal) {
      updateVerifiedWifi(db, h.tail, airline, h.verdict);
      if (skip.has(h.tail)) continue;
      const prev = fleetRow.get(h.tail, airline) as Parameters<typeof emitFleetStatusChange>[0];
      const next = fleetStatusFromWifi(h.verdict);
      if (prev && prev.starlink_status !== next) {
        if (leaveFindToDiscovery(db, airline, h.tail, prev.starlink_status, next, now)) continue;
        setFleet.run(next, h.verdict, h.tail, airline);
        emitFleetStatusChange(prev, next);
      }
    }
  })();
  for (const h of heal) {
    emitSettleTransition(
      { wifi: h.current, at: h.current_at },
      h.verdict,
      h.settled,
      "reconcile",
      airline
    );
    // Every change is named, so a settle_transition burst traces to its tails.
    info(`${h.tail}: verified_wifi ${h.current ?? "NULL"} → ${h.verdict} (${h.settled.reason})`);
  }
  metrics.gauge(GAUGES.CONSENSUS_DISPUTED_TAILS, disputed, {
    airline: normalizeAirlineTag(airline),
  });
  return heal.length;
}

function airlineStarlinkHistories(db: Database, airline: string): Map<string, StarlinkHistory> {
  const q = starlinkHistorySql(OBSERVED_WIFI_SOURCES, airline);
  const rows = db.query(q.sql).all(...q.params) as HistoryRow[];
  const independent = new Set(
    (
      db
        .query(
          `SELECT TailNumber FROM starlink_planes WHERE airline = ? AND ${INDEPENDENT_LISTING_WHERE}`
        )
        .values(airline) as [string][]
    ).map(([t]) => t)
  );
  const settledOff = new Set(
    (
      db
        .query(`SELECT tail_number FROM united_fleet WHERE airline = ? AND ${SETTLED_OFF_WHERE}`)
        .values(airline) as [string][]
    ).map(([t]) => t)
  );
  return new Map(
    rows.map(({ tail_number, ...h }) => [
      tail_number,
      {
        ...h,
        independentListing: independent.has(tail_number),
        settledOff: settledOff.has(tail_number),
      },
    ])
  );
}

const onStarlink = (wifi: string | null) => wifi === null || wifi === "Starlink";

/**
 * Count a listing's settle when it crosses the equipped line (an unverified
 * listing counts as equipped, so NULL sits on the Starlink side). A listing
 * that was never settled (no verified_at) was never counted on a read of its
 * own, so its first settle off Starlink is `first_settle`, not a move: a new
 * sheet row whose reads are Viasat would otherwise trip the from_starlink
 * burst alert the hour it is listed.
 */
export function emitSettleTransition(
  prev: { wifi: string | null; at: number | null },
  next: string | null,
  settled: WifiConsensus,
  path: "reconcile" | "verifier",
  airline: string
): void {
  if (onStarlink(prev.wifi) === onStarlink(next)) return;
  const firstSettle = prev.wifi === null && prev.at === null;
  metrics.increment(COUNTERS.CONSENSUS_SETTLE_TRANSITION, {
    direction: onStarlink(next) ? "to_starlink" : firstSettle ? "first_settle" : "from_starlink",
    reason: normalizeSettleRule(settled.rule),
    path,
    airline: normalizeAirlineTag(airline),
  });
}

/**
 * Tails whose clean reads in the last 7 days include both Starlink and a named
 * other provider, per airline: the feed disagreeing with itself. A jump is
 * the early signal of upstream noise like the Oct-2026 ViaSat/Thales burst.
 */
export function conflictingReadingTails(
  db: Database,
  now = unixNow()
): Array<{ airline: string; tails: number }> {
  return db
    .query(
      `SELECT airline, COUNT(*) AS tails FROM (
         SELECT airline, tail_number FROM starlink_verification_log
         WHERE checked_at >= ? AND tail_confirmed = 1 AND airline IS NOT NULL
           AND source IN (${placeholders(OBSERVED_WIFI_SOURCES)}) AND ${CLEAN_OBSERVATION_WHERE}
         GROUP BY airline, tail_number
         HAVING SUM(has_starlink = 1) > 0 AND SUM(has_starlink = 0 AND wifi_provider <> 'None') > 0
       ) GROUP BY airline`
    )
    .all(now - 7 * DAY_SEC, ...OBSERVED_WIFI_SOURCES) as Array<{ airline: string; tails: number }>;
}

/** The headline equipped count per airline with listings (equippedSql). */
export function equippedCountsByAirline(
  db: Database
): Array<{ airline: string; equipped: number }> {
  return db
    .query(
      `SELECT sp.airline, COUNT(*) AS equipped FROM starlink_planes sp
       WHERE sp.airline IS NOT NULL AND ${equippedSql("sp")} GROUP BY sp.airline`
    )
    .all() as Array<{ airline: string; equipped: number }>;
}

/**
 * A 'negative' settle outranks everything (equippedSql, tailEvidence), so a
 * tail retrofitted after it was settled answered a firm "not Starlink" while
 * its two newest United.com checks said Starlink: an ambiguous 30-day window
 * (2 Starlink, 2 Viasat) never re-settles, and the streak override needs 3.
 * Both checks must fall inside the trailing window: two old Starlink rows on
 * a tail nobody has looked at since are not news.
 *
 * Returned whatever the current status, because the rule has to hold after
 * the demotion too: reconcileConsensus won't re-settle these tails to another
 * provider until a newer check breaks the pair.
 */
function retrofittedNegatives(db: Database, now: number, tail?: string): RetrofitCandidate[] {
  const sources = placeholders(OBSERVED_WIFI_SOURCES);
  return db
    .query(
      `SELECT f.tail_number, f.starlink_status, f.fleet, f.airline FROM united_fleet f
       WHERE f.airline IS NOT NULL ${tail === undefined ? "" : "AND f.tail_number = ?"}
         AND (SELECT COUNT(*) FROM (
               SELECT has_starlink, checked_at FROM starlink_verification_log
               WHERE tail_number = f.tail_number AND airline = f.airline AND tail_confirmed = 1
                 AND source IN (${sources}) AND ${CLEAN_OBSERVATION_WHERE}
               ORDER BY checked_at DESC LIMIT 2
             ) WHERE has_starlink = 1 AND checked_at >= ?) = 2`
    )
    .all(
      ...(tail === undefined ? [] : [tail]),
      ...OBSERVED_WIFI_SOURCES,
      now - TRAILING_WINDOW_SEC
    ) as RetrofitCandidate[];
}

type RetrofitCandidate = {
  tail_number: string;
  starlink_status: string | null;
  fleet: string | null;
  airline: string;
};

/**
 * A tail the sheet or our roster names as a type the airline announced it is
 * rebuilding with Starlink (type-conversions.ts), and no clean check of ours
 * since that announcement: whatever it read before, it read the old type. N963SW
 * and N973SW read "no Wi-Fi" on united.com in August 2026 as CRJ200s; on Dec 16
 * United named the CRJ450 and the sheet listed both as CRJ450s with Starlink.
 * Their August settle answered a firm "no" for a flight they fly as CRJ450s,
 * while the tail's own page said the reading predates the listing.
 *
 * Returned whatever the current status, as retrofittedNegatives is: the
 * consensus sweep must not re-settle such a tail from its old reads either.
 * The first clean check from the announcement on takes it off this list, and
 * from then our reads decide it as any other tail's.
 */
function rebuiltUnreadNegatives(db: Database, now: number, tail?: string): RetrofitCandidate[] {
  const today = new Date(now * 1000).toISOString().slice(0, 10);
  const sources = placeholders(OBSERVED_WIFI_SOURCES);
  const out: RetrofitCandidate[] = [];
  for (const code of Object.keys(AIRLINES)) {
    for (const conv of conversionsFor(code)) {
      if (today < conv.announced) continue;
      const since = conversionAnnouncedSec(conv);
      const rows = db
        .query(
          `SELECT f.tail_number, f.starlink_status, f.fleet, f.airline,
                  ${tailAircraftTypeSql("f.tail_number", "f.airline")} AS roster_type,
                  (SELECT GROUP_CONCAT(sp.aircraft, '|') FROM starlink_planes sp
                   WHERE sp.TailNumber = f.tail_number AND sp.airline = f.airline) AS listed_types
           FROM united_fleet f
           WHERE f.airline = ? ${tail === undefined ? "" : "AND f.tail_number = ?"}
             AND NOT EXISTS (
               SELECT 1 FROM starlink_verification_log
               WHERE tail_number = f.tail_number AND airline = f.airline AND tail_confirmed = 1
                 AND source IN (${sources}) AND ${CLEAN_OBSERVATION_WHERE} AND checked_at >= ?
             )`
        )
        .all(code, ...(tail === undefined ? [] : [tail]), ...OBSERVED_WIFI_SOURCES, since) as Array<
        RetrofitCandidate & { roster_type: string | null; listed_types: string | null }
      >;
      for (const r of rows) {
        const types = [r.roster_type, ...(r.listed_types ?? "").split("|")];
        if (!types.some((t) => t && normalizeAircraftType(t) === conv.to)) continue;
        out.push({
          tail_number: r.tail_number,
          starlink_status: r.starlink_status,
          fleet: r.fleet,
          airline: r.airline,
        });
      }
    }
  }
  return out;
}

/** The tails our older reads may not settle on another provider; one of them with `tail`. */
function keptUnsettled(db: Database, now: number, tail?: string): RetrofitCandidate[] {
  return [...retrofittedNegatives(db, now, tail), ...rebuiltUnreadNegatives(db, now, tail)];
}

/**
 * A tail of a subfleet's type that the sheet lists in the subfleet, which its
 * airline announced with Starlink, settled 'negative' on reads from before the
 * subfleet's service start (announced-subfleets.ts). From that day those reads
 * no longer count (preServiceReadSql), and the reads made since are too few to
 * settle it: N74751, N74753, N74755 and N74756 read Viasat on united.com in
 * November and December 2026, before United's Coastliner flew, and the settle
 * answered a firm "no" for flights they fly as Coastliners. Two reads of another provider
 * from the service start on make a settle that stands, as on any tail.
 */
function preServiceNegatives(db: Database, now: number): RetrofitCandidate[] {
  const sources = placeholders(OBSERVED_WIFI_SOURCES);
  return subfleetsInService(now).flatMap(
    (s) =>
      db
        .query(
          `SELECT f.tail_number, f.starlink_status, f.fleet, f.airline FROM united_fleet f
           WHERE f.airline = ? AND f.starlink_status = 'negative'
             AND EXISTS (
               SELECT 1 FROM starlink_planes sp
               WHERE sp.TailNumber = f.tail_number AND sp.airline = f.airline
                 AND sp.sheet_subfleet = ?
             )
             AND ${FAMILY_SQL[s.family](tailAircraftTypeSql("f.tail_number", "f.airline"))}
             AND (
               SELECT COUNT(*) FROM starlink_verification_log
               WHERE tail_number = f.tail_number AND airline = f.airline AND tail_confirmed = 1
                 AND source IN (${sources}) AND ${CLEAN_OBSERVATION_WHERE}
                 AND has_starlink = 0 AND checked_at >= ?
             ) < ?`
        )
        .all(
          s.airline,
          s.code,
          ...OBSERVED_WIFI_SOURCES,
          serviceFromSec(s),
          DEFAULT_CONSENSUS_RULE.minObs
        ) as RetrofitCandidate[]
  );
}

/**
 * The tails that the sheet has listed since our reads of another provider, and
 * that have not been read since (listing-rule.ts, reads_count_from): those
 * reads are of the plane before its fit, and settle nothing. One with `tail`.
 */
function outlistedNegatives(db: Database, tail?: string): RetrofitCandidate[] {
  return db
    .query(
      `SELECT f.tail_number, f.starlink_status, f.fleet, f.airline FROM united_fleet f
       WHERE ${tail === undefined ? "" : "f.tail_number = ? AND"} f.airline = 'UA'
         AND ${listingSpeaksAloneSql("f.tail_number", "f.airline")}`
    )
    .all(...(tail === undefined ? [] : [tail])) as RetrofitCandidate[];
}

/**
 * Drop the settle to 'unknown' and, unless told not to, queue a prompt
 * re-check; the next clean check decides. The listing's non-Starlink
 * verified_wifi is cleared with it: syncSpreadsheetToFleet re-derives the
 * status from that column every hour, and leaving 'Viasat' there re-settled
 * the tail 'negative' on the next scrape (reconcileConsensus skips these tails
 * for the same reason).
 */
function demoteNegatives(
  db: Database,
  retrofits: RetrofitCandidate[],
  now: number,
  { requeue = true }: { requeue?: boolean } = {}
): number {
  const stale = retrofits.filter((r) => r.starlink_status === "negative");
  if (stale.length === 0) return 0;
  const recheck = requeue
    ? ", next_check_after = ?, discovery_priority = MAX(discovery_priority, 0.9)"
    : "";
  const demote = db.query(
    `UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL${recheck}
     WHERE tail_number = ? AND airline = ? AND starlink_status = 'negative'`
  );
  const clearListing = db.query(
    `UPDATE starlink_planes SET verified_wifi = NULL, verified_at = ?
     WHERE TailNumber = ? AND airline = ? AND verified_wifi <> 'Starlink'`
  );
  db.transaction(() => {
    for (const r of stale) {
      demote.run(...(requeue ? [now] : []), r.tail_number, r.airline);
      clearListing.run(now, r.tail_number, r.airline);
      emitFleetStatusChange(r, "unknown");
    }
  })();
  info(`Demoted ${stale.length} negative settle(s) that our reads no longer stand behind`);
  return stale.length;
}

export function demoteRetrofittedNegatives(db: Database, now = unixNow()): number {
  return demoteNegatives(db, retrofittedNegatives(db, now), now);
}

/**
 * Get mismatches between spreadsheet data and verified data
 * Returns planes where:
 * - Spreadsheet says Starlink but verification says otherwise
 * - Or spreadsheet says no Starlink but verification found Starlink
 */
export interface WifiMismatch {
  TailNumber: string;
  Aircraft: string;
  OperatedBy: string;
  spreadsheet_wifi: string;
  verified_wifi: string;
  verified_at: number;
  DateFound: string;
}

// Excludes 'None': united.com flaps Starlink↔None on regionals, so 'None' isn't
// an actionable sheet contradiction. Shared by getWifiMismatches +
// getVerificationSummary so /api/mismatches list and summary.count can't drift.
const SHEET_YES_VERIFIED_NO = `(${sheetSaysStarlink("wifi")} AND verified_wifi != 'Starlink')`;
const WIFI_MISMATCH_PREDICATE = `verified_wifi IS NOT NULL
       AND verified_wifi != 'None'
       AND COALESCE(sheet_gid, '') <> '${FIT_LINE_GID}'
       AND (
         ${SHEET_YES_VERIFIED_NO}
         OR
         (NOT ${sheetSaysStarlink("wifi")} AND verified_wifi = 'Starlink')
       )`;

/** A reported listing drops off the log after this long without our check
 * agreeing: a sheet row that never confirms is more likely a wrong listing
 * than a slow one (N77426 sat at 31 of 31 Viasat reads before the sheet
 * withdrew it), and a parked plane we cannot check is not news for months.
 * It bounds what reads as news (the Atom feed). The /newly-equipped panel
 * takes every listing, so an old one the sheet still keeps stays findable. */
export const REPORTED_MAX_AGE_DAYS = 30;

type ListedNotCountedRow = Omit<
  ReportedInstall,
  "reason" | "observed_wifi" | "observed_at" | "unconfirmed"
> & {
  listing_wifi: string | null;
  listing_at: number | null;
  settled_at: number | null;
  regional_flap: number;
  dated: number;
  note_holds: number;
  listing_hold: ListingHold | null;
  read_since: string | null;
  read_since_at: number | null;
  shop_exit_ended: number;
};

/**
 * Every tail the community sheet lists as Starlink and no count includes, with
 * the reason (sql/listed-not-counted.ts). One row per tail. Never equipped, so
 * a tail is here or in the equipped set, never both. Independent listings
 * only: a row our own discovery wrote is not a sheet listing, and it outlives
 * a contrary check until the next good scrape purges it, which in November
 * 2026 was three weeks away. Sheet-fed airlines only: United today.
 *
 * `scope` narrows it. "log" is what the dated install log shows: organically
 * dated rows inside REPORTED_MAX_AGE_DAYS. "tail" is what a tail's own page
 * calls reported: the log's rows, those past its window that no check has read
 * on another system since it ended, and any listing still awaiting our check,
 * since nothing we read has contradicted it however old it is. Every row says
 * whether it is in it (`unconfirmed`). `tail` asks about one plane alone.
 */
export function getListedNotCounted(
  db: Database,
  airline: AirlineFilter,
  opts: {
    scope?: "log" | "tail";
    tail?: string;
    limit?: number;
    now?: number;
    approxDates?: boolean;
  } = {}
): ReportedInstall[] {
  const sp = "starlink_planes";
  const ofTail = `tail_number = ${sp}.TailNumber AND airline = ${sp}.airline`;
  const settled = (column: string) =>
    `(SELECT uf.${column} FROM united_fleet uf
      WHERE uf.tail_number = ${sp}.TailNumber AND uf.airline = ${sp}.airline
        AND uf.starlink_status = 'negative')`;
  const readSince = (column: string) =>
    `(SELECT ${column} FROM starlink_verification_log
      WHERE ${ofTail} AND ${sp}.listing_hold = 'other_reading'
        AND tail_confirmed = 1 AND has_starlink = 0 AND ${CLEAN_OBSERVATION_WHERE}
        AND checked_at >= ${sp}.listed_at ORDER BY checked_at DESC LIMIT 1)`;
  const now = opts.now ?? unixNow();
  const q = withAirline(
    `SELECT airline, TailNumber, aircraft as Aircraft, OperatedBy, ${listedOnSql(sp)} AS DateFound,
            verified_wifi AS listing_wifi, verified_at AS listing_at,
            ${settled("verified_wifi")} AS settled_wifi,
            ${settled("verified_at")} AS settled_at,
            ${regionalFlapSql(ofTail)} AS regional_flap,
            (SELECT COUNT(*) FROM starlink_verification_log
             WHERE ${ofTail} AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
               AND checked_at >= COALESCE(
                 CAST(strftime('%s', substr(${listedOnSql(sp)}, 1, 10)) AS INTEGER), 0)
            ) AS checks_since_listed,
            (SELECT MAX(checked_at) FROM starlink_verification_log
             WHERE ${ofTail} AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
            ) AS last_read_at,
            (SELECT uf.first_read_taken_back_at FROM united_fleet uf
             WHERE uf.tail_number = ${sp}.TailNumber AND uf.airline = ${sp}.airline
            ) AS first_read_taken_back_at,
            (SELECT uf.first_read_taken_back_reason FROM united_fleet uf
             WHERE uf.tail_number = ${sp}.TailNumber AND uf.airline = ${sp}.airline
            ) AS first_read_taken_back_reason,
            (${INSTALL_FILTER}) AS dated,
            ${modHoldSql(`${sp}.TailNumber`, `${sp}.airline`)} AS note_holds,
            listing_hold, ${readSince("wifi_provider")} AS read_since,
            ${readSince("checked_at")} AS read_since_at,
            CASE WHEN ${shopExitEndedSql(sp)} THEN 1 ELSE 0 END AS shop_exit_ended,
            (SELECT wifi_provider FROM starlink_verification_log
             WHERE ${ofTail} AND ${TAIL_CHECK_WHERE} ORDER BY checked_at DESC LIMIT 1
            ) AS last_read_wifi,
            (SELECT COUNT(*) FROM starlink_verification_log
             WHERE ${ofTail} AND ${TAIL_CHECK_WHERE} AND has_starlink = 1) AS starlink_reads,
            ${shopExitFactColumnsSql(sp)},
            (SELECT uf.shop_exit_withdrawn_at FROM united_fleet uf
             WHERE uf.tail_number = ${sp}.TailNumber AND uf.airline = ${sp}.airline
            ) AS shop_exit_withdrawn_at
     FROM ${sp}
     WHERE ${listedNotCountedSql(sp)}${opts.tail ? " AND TailNumber = ?" : ""}`,
    // Only a sheet-fed airline has a sheet to disagree with.
    airlineCodes(airline).filter((code) => AIRLINES[code]?.lastUpdatedOwner === "sheet-scrape"),
    "",
    opts.tail ? [opts.tail] : []
  );
  // A tail listed twice speaks through the row that carries a verdict.
  const rows = db
    .query(`${q.sql} ORDER BY airline, TailNumber, verified_wifi IS NULL, id`)
    .all(...q.params) as ListedNotCountedRow[];
  // Whether a listing found on `day` was still inside the log's window at `at`.
  const inWindow = (day: string, at: number) => day >= isoDateDaysAgo(REPORTED_MAX_AGE_DAYS, at);
  // A tab load stamps its day on every row under an ordinary gid; only the
  // day's shape gives it away, as on the tail page (database/tails.ts).
  const massDays = new Map<string, Set<string>>();
  const massDaysOf = (code: string) => {
    let days = massDays.get(code);
    if (!days) {
      days = new Set(excludeMassWriteDays(getDailyInstalls(db, code)).excluded.map((d) => d.day));
      massDays.set(code, days);
    }
    return days;
  };
  const seen = new Set<string>();
  const out: ReportedInstall[] = [];
  for (const r of rows) {
    const key = `${r.airline}:${r.TailNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const why = uncountedReason({
      listingWifi: r.listing_wifi,
      settledWifi: r.settled_wifi,
      regionalFlap: r.regional_flap === 1,
      noteHolds: r.note_holds === 1,
      hold: r.listing_hold,
      readSince: r.read_since,
    });
    if (!why) continue;
    const foundOn = (r.DateFound ?? "").slice(0, 10);
    const inLog = r.dated === 1 && inWindow(foundOn, now);
    if (opts.scope === "log" && !inLog) continue;
    const uncontradicted = why.reason !== "other_provider" && why.reason !== "no_wifi";
    const settledAt = r.settled_wifi === null ? r.read_since_at : r.settled_at;
    // The window's end alone is no news of the plane. Only a check made past it
    // that still reads another system makes the page and its flights say "No".
    const checkedAt = r.last_read_at ?? settledAt ?? r.listing_at;
    const readPastWindow =
      checkedAt !== null &&
      r.last_read_wifi !== "Starlink" &&
      !inWindow(foundOn, Math.min(checkedAt, now));
    const unconfirmed = uncontradicted || (r.dated === 1 && !readPastWindow);
    if (opts.scope === "tail" && !unconfirmed) continue;
    const fromListing = why.observedWifi !== null && why.observedWifi === r.listing_wifi;
    out.push({
      airline: r.airline,
      TailNumber: r.TailNumber,
      Aircraft: r.Aircraft,
      OperatedBy: r.OperatedBy,
      DateFound: r.DateFound,
      reason: why.reason,
      observed_wifi: why.observedWifi,
      observed_at: why.observedWifi === null ? null : fromListing ? r.listing_at : settledAt,
      last_read_at: r.last_read_at,
      checks_since_listed: r.checks_since_listed,
      last_read_wifi: r.last_read_wifi,
      settled_wifi: r.settled_wifi ?? (r.listing_wifi === "Starlink" ? null : r.listing_wifi),
      starlink_reads: r.starlink_reads,
      unconfirmed,
      first_read_taken_back_at: r.first_read_taken_back_at,
      first_read_taken_back_reason: r.first_read_taken_back_reason,
      shop_exit_taken_back: shopExitTakenBackOf(r),
      ...(opts.approxDates && {
        found_approx:
          /^\d{4}-\d{2}-\d{2}/.test(r.DateFound ?? "") &&
          (r.dated === 0 || massDaysOf(r.airline).has(r.DateFound.slice(0, 10))),
      }),
    });
  }
  out.sort(
    (a, b) =>
      (b.DateFound ?? "").localeCompare(a.DateFound ?? "") ||
      a.TailNumber.localeCompare(b.TailNumber)
  );
  return opts.limit === undefined ? out : out.slice(0, opts.limit);
}

/**
 * The sheet's listing of `tail`, where its own page answers "Not confirmed" for
 * it: a flight assigned such a plane gives that same answer and never a bare
 * "No". The page and its flights both read getListedNotCounted's "tail" scope,
 * so they change together. Null for a plane the sheet doesn't list, one we
 * count, one a check made past the log's window still read on another system,
 * whose page says "No", and one a sure hangar note holds, whose page says "Not yet".
 */
export function getUnconfirmedListing(
  db: Database,
  airline: AirlineFilter,
  tail: string,
  now = unixNow()
): ReportedInstall | null {
  // Pages ask about every plane they name, so the short list is read once for all.
  const today = utcToday(now * 1000);
  const listed = untilWrite(
    db,
    `unconfirmed:${airlineCodes(airline)}:${today}`,
    () => getListedNotCounted(db, airline, { scope: "tail", now }),
    true
  );
  const row = listed.find((r) => r.TailNumber === tail);
  if (!row) return null;
  const note = getSheetModNote(db, row.airline, tail, today);
  return note && !note.unsure ? null : row;
}

/**
 * The /newly-equipped page's rows of getListedNotCounted: the planes on their
 * first day on the sheet first, newest listing first, then the rest by the day
 * found. The page draws the two apart.
 */
export function getReportedPanel(
  db: Database,
  airline: AirlineFilter,
  now = unixNow()
): ReportedInstall[] {
  const firstDay = listingsOnFirstDay(db, now);
  const listedAt = db.query(
    "SELECT MAX(listed_at) AS at FROM starlink_planes WHERE airline = ? AND TailNumber = ?"
  );
  const workbookReadAt = db.query(
    `SELECT fetched_at AS at FROM fleet_progress_tails
     WHERE airline = ? AND tail = ? AND state IN ('in_mod', 'verification_needed')`
  );
  type At = { at: number | null } | null;
  return getListedNotCounted(db, airline, { approxDates: true, now })
    .map((r) => ({
      ...r,
      listed_at: (listedAt.get(r.airline, r.TailNumber) as At)?.at ?? null,
      first_day: r.airline === "UA" && firstDay.has(r.TailNumber),
      ...(r.reason === "workbook_mark" && {
        workbook_read_at: (workbookReadAt.get(r.airline, r.TailNumber) as At)?.at ?? null,
      }),
    }))
    .sort(
      (a, b) =>
        Number(b.first_day) - Number(a.first_day) ||
        (a.first_day ? (b.listed_at ?? 0) - (a.listed_at ?? 0) : 0)
    );
}

/** The install log's second list: getListedNotCounted, narrowed to the log. */
export function getReportedInstalls(
  db: Database,
  airline: AirlineFilter,
  limit = 25,
  now = unixNow()
): ReportedInstall[] {
  return getListedNotCounted(db, airline, { scope: "log", limit, now });
}

export function getWifiMismatches(db: Database, airline?: AirlineFilter): WifiMismatch[] {
  const q = withAirline(
    `SELECT
       TailNumber,
       aircraft as Aircraft,
       OperatedBy,
       wifi as spreadsheet_wifi,
       verified_wifi,
       verified_at,
       DateFound
     FROM starlink_planes
     WHERE ${WIFI_MISMATCH_PREDICATE}`,
    airline
  );
  return db.query(`${q.sql} ORDER BY verified_at DESC`).all(...q.params) as WifiMismatch[];
}

/**
 * Get verification summary stats
 */
export function getVerificationSummary(
  db: Database,
  airline?: AirlineFilter
): {
  total_planes: number;
  verified_count: number;
  unverified_count: number;
  mismatches_count: number;
  verified_starlink: number;
  verified_none: number;
  verified_other: number;
} {
  const q = withAirline(
    `SELECT
       COUNT(*) as total_planes,
       SUM(CASE WHEN verified_wifi IS NOT NULL THEN 1 ELSE 0 END) as verified_count,
       SUM(CASE WHEN verified_wifi IS NULL THEN 1 ELSE 0 END) as unverified_count,
       SUM(CASE WHEN ${WIFI_MISMATCH_PREDICATE} THEN 1 ELSE 0 END) as mismatches_count,
       SUM(CASE WHEN verified_wifi = 'Starlink' THEN 1 ELSE 0 END) as verified_starlink,
       SUM(CASE WHEN verified_wifi = 'None' THEN 1 ELSE 0 END) as verified_none,
       SUM(CASE WHEN verified_wifi IS NOT NULL AND verified_wifi NOT IN ('Starlink', 'None') THEN 1 ELSE 0 END) as verified_other
     FROM starlink_planes
     WHERE 1=1`,
    airline
  );
  const stats = db.query(q.sql).get(...q.params) as any;

  return {
    total_planes: stats.total_planes || 0,
    verified_count: stats.verified_count || 0,
    unverified_count: stats.unverified_count || 0,
    mismatches_count: stats.mismatches_count || 0,
    verified_starlink: stats.verified_starlink || 0,
    verified_none: stats.verified_none || 0,
    verified_other: stats.verified_other || 0,
  };
}

// ============================================
// Fleet Discovery Functions
// ============================================

/**
 * Calculate discovery priority for an aircraft
 * Higher priority = check sooner
 */
function calculateDiscoveryPriority(
  aircraftType: string | null,
  starlinkStatus: StarlinkStatus,
  tailNumber: string
): number {
  let priority = 0.5;

  // Never verified = highest priority
  if (starlinkStatus === "unknown") priority += 0.3;

  // E175/CRJ-550 more likely to have Starlink
  if (aircraftType) {
    if (/E175|ERJ.?175/i.test(aircraftType)) priority += 0.15;
    if (/CRJ.?550/i.test(aircraftType)) priority += 0.1;
  }

  // Deterministic jitter based on tail number (0.0 to 0.1)
  priority += (tailHash(tailNumber) % 100) / 1000;

  return Math.min(1.0, priority);
}

/** A pipeline read older than this has stopped; its rows no longer say "in mod". */
const PIPELINE_FRESH_SECS = 3 * DAY_SEC;
/** SQL over fleet_progress_tails (unqualified columns): United's progress sheet has the tail in or just out of its fit. */
const PIPELINE_STATE_SQL = "state IN ('in_mod', 'verification_needed')";
const PIPELINE_GROUP = "pipeline";

/** Installs a family being rebuilt as an announced Starlink type counts as
 * over the trailing window before any is found: about one a week. */
const ANNOUNCED_REBUILD_INSTALLS = TRAILING_WINDOW_DAYS / 7;

export interface NegativeRecheckPlan {
  /** Days until a negative tail of this airline is looked at again. */
  daysFor(tailNumber: string, aircraftType: string | null): number;
  /** The tail's family had an install found in the window, or the pipeline names the tail. */
  retrofitting(tailNumber: string, aircraftType: string | null): boolean;
  negativeTails: number;
  groups: CadenceGroup[];
  days: Map<string, number>;
}

/**
 * The re-check plan for an airline's negative tails (discovery-cadence.ts),
 * from what the database already holds: negatives per aircraft family, the
 * installs found in each family over the trailing window, and the tails the
 * install pipeline names as in mod or awaiting verification. Pipeline tails
 * form their own group weighted at an install a day each, which pins them to
 * the shortest interval while still paying for it out of the same budget.
 * The plan spends INTERVAL_BUDGET_SHARE of the old budget; the rest is the
 * ground-gap allowance (recordAirborneSightings).
 */
export function negativeRecheckPlan(
  db: Database,
  airline: string,
  now = unixNow()
): NegativeRecheckPlan {
  const pipeline = new Set(
    (
      db
        .query(
          `SELECT tail FROM fleet_progress_tails
           WHERE airline = ? AND ${PIPELINE_STATE_SQL} AND fetched_at >= ?`
        )
        .all(airline, now - PIPELINE_FRESH_SECS) as { tail: string }[]
    ).map((r) => r.tail)
  );
  const groupOf = (tail: string, type: string | null) =>
    pipeline.has(tail) ? PIPELINE_GROUP : normalizeAircraftType(type);

  const tally = new Map<string, CadenceGroup>();
  const group = (key: string) => {
    let g = tally.get(key);
    if (!g) {
      g = { key, tails: 0, installs: 0 };
      tally.set(key, g);
    }
    return g;
  };
  const negatives = db
    .query(
      "SELECT tail_number, aircraft_type FROM united_fleet WHERE airline = ? AND starlink_status = 'negative'"
    )
    .all(airline) as { tail_number: string; aircraft_type: string | null }[];
  for (const n of negatives) group(groupOf(n.tail_number, n.aircraft_type)).tails++;

  const installs = db
    .query(
      `SELECT ${tailAircraftTypeSql("sp.TailNumber", "sp.airline")} AS aircraft_type
       FROM starlink_planes sp
       WHERE sp.airline = ? AND sp.DateFound >= ?
         AND ${lastingEquippedSql("sp")} AND ${INSTALL_FILTER}`
    )
    .all(airline, isoDateDaysAgo(TRAILING_WINDOW_DAYS, now)) as { aircraft_type: string | null }[];
  for (const i of installs) group(normalizeAircraftType(i.aircraft_type)).installs++;

  const pipelineGroup = tally.get(PIPELINE_GROUP);
  if (pipelineGroup) pipelineGroup.installs = pipelineGroup.tails * TRAILING_WINDOW_DAYS;

  // A type the airline has announced it is rebuilding with Starlink is being
  // retrofitted before our checks find its first one: weighted at an install a
  // week, and so pulled forward when a tail flies again after a ground gap. A
  // rebuilt tail can keep its old type's name in every feed we read.
  const today = new Date(now * 1000).toISOString().slice(0, 10);
  for (const conv of conversionsFor(airline)) {
    if (today < conv.announced) continue;
    for (const key of [conv.from, conv.to]) {
      const g = tally.get(key);
      if (g) g.installs = Math.max(g.installs, ANNOUNCED_REBUILD_INSTALLS);
    }
  }

  const groups = [...tally.values()];
  const days = solveRecheckDays(groups, INTERVAL_BUDGET_SHARE);
  return {
    groups,
    days,
    negativeTails: negatives.length,
    daysFor: (tail, type) =>
      days.get(groupOf(tail, type)) ?? BASELINE_RECHECK_DAYS / INTERVAL_BUDGET_SHARE,
    retrofitting: (tail, type) => (tally.get(groupOf(tail, type))?.installs ?? 0) > 0,
  };
}

/** A find this soon after a ground-gap pull is credited to it: the pulled
 * check, the second reading ~36h later that settles it, and some slack. */
const GAP_CREDIT_SECS = 4 * DAY_SEC;

/**
 * Emit discovery.lag_hours for a tail that has just become known as Starlink:
 * the hours since our own checks last read it as something else. `own` is a
 * discovery check that got there before the sheet listed the tail; `sheet` is
 * the sheet listing a tail our checks had as negative. Returns the hours, or
 * null (nothing emitted) when no negative reading exists to measure from, as
 * with a new delivery.
 */
export function recordDiscoveryLag(
  db: Database,
  tailNumber: string,
  airline: string,
  firstSource: "own" | "sheet",
  fleet: string | null,
  now = unixNow()
): number | null {
  const pulledAt =
    firstSource === "own"
      ? (
          db
            .query(
              "SELECT gap_pulled_at AS at FROM united_fleet WHERE tail_number = ? AND airline = ?"
            )
            .get(tailNumber, airline) as { at: number | null } | null
        )?.at
      : null;
  const trigger =
    firstSource === "sheet"
      ? "sheet"
      : pulledAt && now - pulledAt <= GAP_CREDIT_SECS
        ? "ground_gap"
        : "scheduled";
  const last = db
    .query(
      `SELECT MAX(checked_at) AS at FROM starlink_verification_log
       WHERE tail_number = ? AND airline = ? AND tail_confirmed = 1 AND has_starlink = 0
         AND ${CLEAN_OBSERVATION_WHERE}`
    )
    .get(tailNumber, airline) as { at: number | null } | null;
  if (!last?.at || last.at > now) return null;
  const hours = (now - last.at) / 3600;
  metrics.distribution(DISTRIBUTIONS.DISCOVERY_LAG_HOURS, hours, {
    first_source: firstSource,
    trigger,
    fleet: normalizeFleet(fleet),
    airline: normalizeAirlineTag(airline),
  });
  return hours;
}

/**
 * Upsert an aircraft into the united_fleet table
 */
/**
 * A CRJ550 is a CRJ700 airframe limited to 50 seats, and FR24 names 30 of
 * United's by the airframe ("Mitsubishi CRJ-701ER"). The sheet sync says
 * CRJ-550, so a daily FR24 pass that wrote its name moved those tails to
 * CRJ-700 until the sheet sync put them back minutes later (7 Dec 2026:
 * CRJ-550 75 of 76 and CRJ-700 30 of 32 for ~2 min). A CRJ-700 name never
 * replaces a stored CRJ-550; the sheet's own writer, which does not come
 * through here, can still move a reconverted tail.
 */
/** Each rebuilt type FR24 may still name by its airframe → that airframe's
 * family, whose name never replaces it here. United's CRJ450 is a CRJ200
 * rebuilt (type-conversions.ts), and FR24 and ADS-B carry both as CRJ2. */
const REBUILT_AIRFRAMES: Readonly<Record<string, string>> = {
  "CRJ-550": "CRJ-700",
  "CRJ-450": "CRJ-200",
};

export function keepsRebuiltType(stored: string | null, incoming: string | null): boolean {
  const airframe = REBUILT_AIRFRAMES[normalizeAircraftType(stored)];
  return airframe !== undefined && normalizeAircraftType(incoming) === airframe;
}

/** Sources that make a row discovery may read but no count holds (roster.ts):
 * our own sightings, the sheet's Future tab, and the government's flight file. */
function isUnlistedSource(source: FleetSource): boolean {
  return source === "sighting" || source === "sheet_future" || source === "bts";
}

export function upsertFleetAircraft(
  db: Database,
  tailNumber: string,
  aircraftType: string | null,
  source: FleetSource,
  fleet: string,
  operatedBy: string | null,
  airline: string,
  // Seed verdicts settle starlink_status without the verifier loop. Applied on
  // insert only — re-runs do NOT clobber an existing status (avoids the
  // documented starlink_status tug-of-war between writers). Evidence tiers:
  //  - "observed": a check of ours read the wifi on this tail, never a forum
  //    post, so verified_wifi/verified_at are stamped and the tail is parked
  //    out of the verifier queue for a year.
  //  - "type_rule": the status is a fleet-program inference, not a per-tail
  //    observation. Mirrors reconcileTypeDeterministicFleets: verified stamps
  //    stay NULL and the tail stays verifier-eligible (no parking), so the
  //    per-tail verifier confirms it organically.
  //  - "community": a curated list (AF's FlyerTalk guide) says so, but nobody
  //    here observed it. Same NULL stamps as type_rule, so no surface that
  //    reads verified_wifi can call it "verified".
  seedVerdict?: {
    starlinkStatus: StarlinkStatus;
    verifiedWifi: string | null;
    evidence: "observed" | "type_rule" | "community";
  }
): boolean {
  const now = unixNow();
  // Empty/placeholder type strings must not clobber a real value via COALESCE.
  const type = aircraftType?.trim();
  const feedType = type && !/^unknown$/i.test(type) ? type : null;
  // keepsRebuiltType guards only a tail already stored as rebuilt, so a
  // newcomer FR24 calls a CRJ-701ER (N517GJ, N584GJ) stayed a CRJ-700 for as
  // long as no sheet tab listed it.
  const safeType = flownType(airline, feedType);

  const existing = db
    .query(
      "SELECT id, starlink_status, fleet, airline, aircraft_type FROM united_fleet WHERE tail_number = ?"
    )
    .get(tailNumber) as {
    id: number;
    starlink_status: StarlinkStatus;
    fleet: string | null;
    airline: string | null;
    aircraft_type: string | null;
  } | null;

  const rejected = fleetRejectReason(db, airline, tailNumber, {
    aircraftType: safeType,
    isNew: !existing,
  });
  if (rejected) {
    recordFleetRejection(airline, tailNumber, source, rejected);
    return false;
  }

  if (existing) {
    const keep = keepsRebuiltType(existing.aircraft_type, feedType);
    const keptType = keep ? null : safeType;
    // A row stored without a type was filed by a default or a flight number, so
    // its first type refiles it. Once typed it stays: one odd reading must not
    // move a plane between fleets. Another airline's list never refiles it: its
    // fleet names are its own, and a SkyWest jet can stand on two lists.
    const refile =
      existing.fleet === "unknown" ||
      (safeType !== null &&
        fleet !== "unknown" &&
        existing.airline === airline &&
        normalizeAircraftType(existing.aircraft_type) === "unknown");
    db.query(`
      UPDATE united_fleet
      SET aircraft_type = COALESCE(?, aircraft_type),
          last_seen_at = ?,
          fleet = CASE WHEN ? THEN ? ELSE fleet END,
          operated_by = COALESCE(?, operated_by),
          discovery_priority = ?,
          sighting_only = CASE WHEN ? THEN sighting_only END
      WHERE tail_number = ?
    `).run(
      keptType,
      now,
      refile ? 1 : 0,
      fleet,
      operatedBy,
      calculateDiscoveryPriority(
        keep ? existing.aircraft_type : safeType,
        existing.starlink_status,
        tailNumber
      ),
      isUnlistedSource(source) ? 1 : 0,
      tailNumber
    );
    if (seedVerdict && existing.starlink_status === "unknown") {
      const observed = seedVerdict.evidence === "observed";
      db.query(`
        UPDATE united_fleet
        SET starlink_status = ?, verified_wifi = ?, verified_at = ?, next_check_after = ?
        WHERE tail_number = ?
      `).run(
        seedVerdict.starlinkStatus,
        observed ? seedVerdict.verifiedWifi : null,
        observed && seedVerdict.verifiedWifi ? now : null,
        observed ? now + 365 * 24 * 3600 : 0,
        tailNumber
      );
      emitFleetStatusChange(existing, seedVerdict.starlinkStatus);
    }
  } else {
    const status = seedVerdict?.starlinkStatus ?? "unknown";
    const observed = seedVerdict?.evidence === "observed";
    const priority = calculateDiscoveryPriority(safeType, status, tailNumber);
    db.query(`
      INSERT INTO united_fleet (
        tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
        fleet, operated_by, starlink_status, verified_wifi, verified_at,
        next_check_after, discovery_priority, airline, sighting_only
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tailNumber,
      safeType,
      source,
      now,
      now,
      fleet,
      operatedBy,
      status,
      observed ? (seedVerdict?.verifiedWifi ?? null) : null,
      observed && seedVerdict?.verifiedWifi ? now : null,
      observed ? now + 365 * 24 * 3600 : 0,
      priority,
      airline,
      isUnlistedSource(source) ? 1 : null
    );
  }
  return true;
}

/** A cascade, a ground-gap return or a user lookup asked for this tail by name. */
const BUMPED_PRIORITY = 0.9;
const STATUS_RANK: Record<string, number> = { unknown: 0, negative: 1, confirmed: 2 };

/**
 * SQL: the united_fleet row aliased `uf` is settled Starlink, on the roster
 * and by the listing's consensus-gated verified_wifi. Looking at such a tail
 * again re-confirms it; every other tail is one a check could still settle.
 * Scheduling only: what counts as equipped is sql/equipped.ts.
 */
function settledStarlinkSql(uf: string): string {
  return `(${uf}.starlink_status = 'confirmed' AND EXISTS (
      SELECT 1 FROM starlink_planes _settled
      WHERE _settled.TailNumber = ${uf}.tail_number AND _settled.airline = ${uf}.airline
        AND _settled.verified_wifi = 'Starlink'
    ))`;
}

/** The airline's settled-Starlink tails (settledStarlinkSql). */
export function getSettledStarlinkTails(db: Database, airline: string): Set<string> {
  const rows = db
    .query(
      `SELECT uf.tail_number FROM united_fleet uf WHERE uf.airline = ? AND ${settledStarlinkSql("uf")}`
    )
    .all(airline) as { tail_number: string }[];
  return new Set(rows.map((r) => r.tail_number));
}

export function isSettledStarlink(db: Database, tailNumber: string, airline: string): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM united_fleet uf
         WHERE uf.tail_number = ? AND uf.airline = ? AND ${settledStarlinkSql("uf")}`
      )
      .get(tailNumber, airline) !== null
  );
}

/** Discovery's pace between readings of a tail whose consensus has not settled (±10%). */
const UNSETTLED_RECHECK_SECS = 36 * 3600;

/**
 * The pace, for both jobs, between readings of a tail whose newest reading is
 * Starlink and that is not settled Starlink yet: daily, the pace the verifier
 * already keeps for a listing our reads dispute. After one Starlink read a
 * listed tail's verdict cleared, it stopped being "disputed" and fell to the
 * three-day pace (N17303, N77571 and N71411 waited 65 to 83 hours for a second
 * read, with flights to read it through). It moves when a tail is read, not
 * whether: every read still claims its slot from the check budget.
 */
const AWAITING_SETTLE_RECHECK_HOURS = 24;
const AWAITING_SETTLE_RECHECK_SECS = AWAITING_SETTLE_RECHECK_HOURS * 3600;

/**
 * Two readings of united.com minutes apart are one look at the same page, but
 * the consensus counts each. A tail still being settled can be read by the
 * verifier (it is listed) and by discovery (it was moved to the front of the
 * queue) inside the same few minutes, and those two rows could carry a
 * listing past the reads-in-a-row rule a day and a half early.
 *
 * Returns when discovery may next read the tail, if its newest `source` row is
 * a clean reading of the tail itself younger than `withinSecs`; null when a
 * read now is in order. The time returned is that reading plus the pace
 * discovery already keeps between readings of an unsettled tail, so whichever
 * job read first, the readings that follow are as far apart as they always
 * were. A reading that already changed the consensus away from the roster's
 * status never waits: that discovery check is what writes the change to the
 * roster.
 *
 * A tail no count includes yet waits in one state only: its newest reading is
 * its first Starlink one, where a second look at the same page minutes later
 * is the pair this exists to stop, and the daily pace is what that tail is on
 * anyway. Otherwise it is read as soon as it is due. In particular the prompt
 * reading the hourly job queues once a tail's two newest readings are Starlink
 * is the reading that counts it, and this put it off 35 hours on nine of the
 * 25 tails found in the nine days to 26 Nov 2026. A tail the site already
 * counts on lasting evidence loses nothing by waiting: the wait decides only
 * how soon its listing reads as verified. A shop-exit count is not that: it
 * ends by the clock unless these readings catch up (sql/equipped.ts).
 */
export function settleReadNotBefore(
  db: Database,
  plane: { tail_number: string; starlink_status: string | null },
  source: VerificationSource,
  withinSecs: number,
  now = unixNow()
): number | null {
  const last = db
    .query(
      `SELECT checked_at, tail_confirmed, has_starlink, (${CLEAN_OBSERVATION_WHERE}) AS clean
       FROM starlink_verification_log
       WHERE tail_number = ? AND source = ?
       ORDER BY checked_at DESC, id DESC LIMIT 1`
    )
    .get(plane.tail_number, source) as {
    checked_at: number;
    tail_confirmed: number | null;
    has_starlink: number | null;
    clean: number;
  } | null;
  if (!last || !last.clean || last.tail_confirmed !== 1) return null;
  if (last.checked_at > now || last.checked_at <= now - withinSecs) return null;
  const counted =
    db
      .query(
        `SELECT 1 FROM starlink_planes sp
         WHERE sp.TailNumber = ? AND sp.airline = 'UA' AND ${lastingEquippedSql("sp")}`
      )
      .get(plane.tail_number) != null;
  if (!counted) {
    if (last.has_starlink !== 1) return null;
    const before = db
      .query(
        `SELECT has_starlink FROM starlink_verification_log
         WHERE tail_number = ? AND source = ? AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
         ORDER BY checked_at DESC, id DESC LIMIT 1 OFFSET 1`
      )
      .get(plane.tail_number, source) as { has_starlink: number } | null;
    if (before?.has_starlink === 1) return null;
    // The second reading the two-read rule waits on goes on the tail's next
    // flight: the turn discovery planned for it (once the first reading's
    // flight has landed) comes due well inside the half day, and the flight
    // pick passes over the departure the first reading looked at. Held to
    // the daily pace here, that turn waited 24 hours for nothing.
    if (source === "united" && last.checked_at <= now - SAME_LOOK_SECS) {
      const awaited = awaitingSecondRead(db, plane.tail_number);
      if (awaited && awaited.readAt === last.checked_at && knowsDeparture(awaited)) return null;
    }
  }
  const settled = consensusToFleetStatus(
    computeWifiConsensus(db, plane.tail_number, { sources: OBSERVED_WIFI_SOURCES, airline: "UA" })
      .verdict
  );
  if (settled !== null && settled !== plane.starlink_status) return null;
  return (
    last.checked_at +
    (last.has_starlink === 1 ? AWAITING_SETTLE_RECHECK_SECS : UNSETTLED_RECHECK_SECS)
  );
}

/**
 * Two readings of a tail's united.com page closer than this, by either job,
 * are one look at the same page: N94750 was read 30 seconds apart and N32404
 * 20 minutes apart (3 to 5 Dec 2026), both times as Viasat.
 */
export const SAME_LOOK_SECS = 3600;

/**
 * A tail the sheet does not list, whose newest clean reading is Starlink and
 * whose readings don't yet settle it Starlink: the next reading is one the
 * settling rule waits on. That is the second of two when this reading is the
 * only one in its 30-day window, and the second or third of three in a row
 * when an older reading names another provider (a retrofit transition).
 */
export interface AwaitedSecondRead {
  /** When the newest reading was made. */
  readAt: number;
  /** As the log holds them (UA123, ORD-DEN): the departure that reading looked at. */
  flightNumber: string | null;
  route: string | null;
  /** Where the daily pace puts the second reading: the latest it may come. */
  dailyTurn: number;
}

/**
 * The tail's AwaitedSecondRead, or null. A sheet-listed tail is never one:
 * the verifier and the listing's daily pace (applyFirstRead) time those
 * readings, and moving them sooner waits on the owner's word on united.com's
 * terms.
 *
 * The three-in-a-row readings of a retrofit transition were once left to the
 * daily pace: N47340 read Starlink on 16 Dec 2026 at 10:14 after a Viasat read
 * on its ferry, and counted 26 hours later, its last two readings an hour
 * apart on the same departure. Each reading still claims its slot from the
 * check budget; only when it is taken moves.
 */
export function awaitingSecondRead(db: Database, tailNumber: string): AwaitedSecondRead | null {
  const fleet = db
    .query("SELECT 1 FROM united_fleet WHERE tail_number = ? AND airline = 'UA'")
    .get(tailNumber);
  if (!fleet) return null;
  const listedOrCounted = db
    .query(
      `SELECT 1 FROM starlink_planes sp
       WHERE sp.TailNumber = ? AND sp.airline = 'UA'
         AND (${independentListingSql("sp")} OR ${lastingEquippedSql("sp")})
       LIMIT 1`
    )
    .get(tailNumber);
  if (listedOrCounted) return null;
  const consensus = computeWifiConsensus(db, tailNumber, {
    sources: OBSERVED_WIFI_SOURCES,
    airline: "UA",
  });
  if (consensus.verdict === "Starlink" || consensus.n === 0) return null;
  const reads = db
    .query(
      `SELECT checked_at, has_starlink, flight_number, route FROM starlink_verification_log
       WHERE tail_number = ? AND source = 'united' AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
         AND checked_at >= ?
       ORDER BY checked_at DESC, id DESC`
    )
    .all(tailNumber, unixNow() - TRAILING_WINDOW_SEC) as Array<{
    checked_at: number;
    has_starlink: number;
    flight_number: string | null;
    route: string | null;
  }>;
  const read = reads[0];
  if (!read || read.has_starlink !== 1) return null;
  // Every Starlink reading in the window is newer than every other one: a
  // first change of provider. A tail that went back to another provider after
  // Starlink is read on its usual pace, or it would be read at every flip.
  const run = reads.findIndex((r) => r.has_starlink !== 1);
  if (run >= 0 && reads.slice(run).some((r) => r.has_starlink === 1)) return null;
  return {
    readAt: read.checked_at,
    flightNumber: read.flight_number,
    route: read.route,
    dailyTurn: read.checked_at + AWAITING_SETTLE_RECHECK_SECS,
  };
}

/** The first reading names its departure, so a flight pick can pass it over. */
export const knowsDeparture = (a: AwaitedSecondRead): boolean => Boolean(a.flightNumber && a.route);

/** Move a tail's discovery turn to `at` when that is sooner. It never moves later. */
export function bringDiscoveryCheckForward(db: Database, tailNumber: string, at: number): void {
  db.query(
    "UPDATE united_fleet SET next_check_after = MIN(COALESCE(next_check_after, ?1), ?1) WHERE tail_number = ?2"
  ).run(at, tailNumber);
}

/**
 * The newest clean reading of the tail itself, by either job, made after
 * `since` and by `now`. Since SAME_LOOK_SECS before `now`, it is the same
 * look a reading now would be.
 */
function sameLookReading(
  db: Database,
  tailNumber: string,
  now: number,
  since = now - SAME_LOOK_SECS
): {
  checked_at: number;
  has_starlink: number;
  flight_number: string | null;
  route: string | null;
  aircraft_type: string | null;
} | null {
  return db
    .query(
      `SELECT checked_at, has_starlink, flight_number, route, aircraft_type
       FROM starlink_verification_log
       WHERE tail_number = ? AND source = 'united' AND tail_confirmed = 1
         AND ${CLEAN_OBSERVATION_WHERE} AND checked_at > ? AND checked_at <= ?
       ORDER BY checked_at DESC, id DESC LIMIT 1`
    )
    .get(tailNumber, since, now) as ReturnType<typeof sameLookReading>;
}

/**
 * A find another job's reading made: the consensus it left is Starlink and
 * the roster did not hold the tail confirmed. Discovery announces it from
 * here as its own check would have, with the reading's flight.
 */
export interface SameLookFind {
  prevStatus: StarlinkStatus;
  consensus: WifiConsensus;
  /** Spelled as the log holds it (UA123). */
  flightNumber: string | null;
  /** ORIGIN-DEST, as the log holds it. */
  route: string | null;
  aircraftType: string | null;
}

/**
 * The hour's clean reading of a tail and the consensus it left, read against
 * the roster status `rowStatus`. `unannounced` when that consensus settles
 * Starlink and the roster does not hold the tail confirmed; `find` when, in
 * addition, the hour's reading itself showed Starlink: the find discovery's
 * turn announces from that reading (takeTurnFromSameLook).
 *
 * With no clean reading in the hour, only a find comes back, from the newest
 * clean reading whatever its age: the consensus can move to Starlink with no
 * reading made, when an older reading of another provider leaves the 30-day
 * window, and that newest Starlink reading is the one that made the find.
 * Null otherwise.
 */
function sameLook(
  db: Database,
  tailNumber: string,
  rowStatus: StarlinkStatus,
  now: number
): {
  last: NonNullable<ReturnType<typeof sameLookReading>>;
  consensus: WifiConsensus;
  settled: StarlinkStatus | null;
  unannounced: boolean;
  find: SameLookFind | null;
} | null {
  const recent = sameLookReading(db, tailNumber, now);
  const last = recent ?? sameLookReading(db, tailNumber, now, 0);
  if (!last) return null;
  if (!recent && (last.has_starlink !== 1 || rowStatus === "confirmed")) return null;
  const consensus = computeWifiConsensus(db, tailNumber, {
    sources: OBSERVED_WIFI_SOURCES,
    airline: "UA",
  });
  const settled = consensusToFleetStatus(consensus.verdict);
  const unannounced = settled === "confirmed" && rowStatus !== "confirmed";
  const find: SameLookFind | null =
    unannounced && last.has_starlink === 1
      ? {
          prevStatus: rowStatus,
          consensus,
          flightNumber: last.flight_number,
          route: last.route,
          aircraftType: last.aircraft_type,
        }
      : null;
  if (!recent && !find) return null;
  return { last, consensus, settled, unannounced, find };
}

/**
 * A roster write that would confirm a United tail the hour's reading found
 * (sameLook) leaves the status to discovery's turn instead, moved up to now:
 * that turn announces the find from the reading (takeTurnFromSameLook).
 * Written confirmed first, by the hourly sheet sync or the reconcile's heal,
 * the find went unannounced, as discovery's turn then saw a confirmed tail.
 * The reconcile's case: a tail the verifier swap-captured before the sheet
 * listed it has no listing to take the settle, so the hour's scrape lists it
 * with no verified Wi-Fi and the heal writes it. True when the write is left.
 *
 * A find whose reading is older than the hour (the window's ageing made it)
 * is left for an hour from the later of discovery's turn and the find's
 * making, when the newest other-provider reading left the window (at latest:
 * an older one may have been the one that tipped it): a 'negative' roster row
 * outranks the listing (tailEvidence), so a discovery that has stopped taking
 * turns must not hold the tail out of the count for more than the hour an
 * in-hour find waits. Discovery's turn alone was no clock for a tail already
 * overdue: hours past while the check budget held the queue, the find was
 * written at once, unannounced.
 */
function leaveFindToDiscovery(
  db: Database,
  airline: string,
  tailNumber: string,
  rowStatus: string | null,
  next: StarlinkStatus,
  now: number
): boolean {
  if (airline !== "UA" || next !== "confirmed" || rowStatus === "confirmed") return false;
  const look = sameLook(db, tailNumber, rowStatus as StarlinkStatus, now);
  if (look?.find == null) return false;
  if (look.last.checked_at <= now - SAME_LOOK_SECS) {
    const window = DEFAULT_CONSENSUS_RULE.windowDays * DAY_SEC;
    const held = db
      .query(
        `SELECT
           (SELECT next_check_after FROM united_fleet WHERE tail_number = ? AND airline = ?) AS turn,
           (SELECT MAX(checked_at) FROM starlink_verification_log
            WHERE tail_number = ? AND airline = ? AND tail_confirmed = 1 AND has_starlink = 0
              AND source IN (${placeholders(OBSERVED_WIFI_SOURCES)})
              AND ${CLEAN_OBSERVATION_WHERE} AND checked_at < ?) AS aged_out`
      )
      .get(tailNumber, airline, tailNumber, airline, ...OBSERVED_WIFI_SOURCES, now - window) as {
      turn: number | null;
      aged_out: number | null;
    };
    const madeAt = Math.max(
      look.last.checked_at,
      held.aged_out === null ? 0 : held.aged_out + window
    );
    if (Math.max(held.turn ?? 0, madeAt) <= now - SAME_LOOK_SECS) return false;
  }
  bumpDiscoveryPriority(db, tailNumber, airline);
  return true;
}

/**
 * Discovery's turn has come for a tail that one of the two jobs read cleanly
 * less than SAME_LOOK_SECS ago. Reading it again would show the same page and
 * spend a slot of the check budget for nothing, so discovery takes that
 * reading as its own: the roster row is written from it, as discovery's own
 * check would have written it, and the next turn is timed from it. Discovery's
 * own failing checks keep their count and back-off. A reading the sheet's
 * listing came after is no exception: it is the listing's look
 * (updateDatabase leaves the turn where it was for it).
 *
 * Returns the turn it set, or null when discovery should read now: no clean
 * reading of the tail itself in the hour, or a find (below) the reading did
 * not itself show. A Starlink reading that moved the consensus to Starlink
 * while the roster did not hold the tail confirmed is a find: the
 * roster is written confirmed from it and `find` comes back, for discovery to
 * announce (the notice, the family's siblings moved up, the search engines
 * told). Reading the page again to announce it cost a check a find, a minute
 * after the verifier's (N758EV, 7 Dec 2026). A find with no reading in the
 * hour is taken the same way, from the newest reading (sameLook says when). The sheet sync leaves such a
 * find's status to this turn (syncSpreadsheetToFleet): written confirmed
 * first by the sync, it was never announced.
 *
 * A tail whose next reading may count it waits only out the hour
 * (nextReadingMayCount): put on the daily pace it waited 35 hours, nine of 25
 * new tails to 26 Nov 2026 (see settleReadNotBefore).
 */
export function takeTurnFromSameLook(
  db: Database,
  tailNumber: string,
  now = unixNow()
): { turn: number; find: SameLookFind | null } | null {
  const row = db
    .query("SELECT starlink_status FROM united_fleet WHERE tail_number = ? AND airline = 'UA'")
    .get(tailNumber) as { starlink_status: StarlinkStatus } | null;
  if (!row) return null;
  const look = sameLook(db, tailNumber, row.starlink_status, now);
  if (!look) return null;
  const { last, consensus, settled, unannounced, find } = look;
  // A find the hour's reading did not itself show is read again, as before.
  if (unannounced && !find) return null;
  if (!find && nextReadingMayCount(db, tailNumber)) {
    const turn = last.checked_at + SAME_LOOK_SECS;
    postponeDiscoveryCheck(db, tailNumber, turn);
    return { turn, find: null };
  }
  const status = settled ?? row.starlink_status;
  updateFleetVerificationResult(
    db,
    tailNumber,
    {
      starlinkStatus: status,
      verifiedWifi: consensus.verdict,
      needsMoreObs: settled === null,
      awaitingSettle: last.has_starlink === 1 && status !== "confirmed",
      // Written as discovery's own clean check, it cleared a listed tail's
      // failing streak and opened the return-to-service week: the tail was
      // retried hourly again, 31 checks in a fortnight against 23 to 26.
      standIn: true,
    },
    last.checked_at
  );
  const { next_check_after: turn } = db
    .query("SELECT next_check_after FROM united_fleet WHERE tail_number = ?")
    .get(tailNumber) as { next_check_after: number };
  return { turn, find };
}

/**
 * United tails holding a find a reading already made (sameLook), oldest turn
 * first: those that are due, and those whose listing our checks have settled on
 * Starlink, due or not. Discovery takes their turns ahead of its queue: a find
 * costs no check, so it waits on neither the queue's order, which puts every
 * unknown tail before a negative one and the head back first while the check
 * budget holds it, nor on the budget. Only tails whose newest clean reading
 * showed Starlink can hold one, so the rest are passed over in SQL.
 *
 * The settled ones are the finds the window's ageing makes: the hourly
 * reconcile settles the listing and moves no turn, so N78003 waited 32 minutes
 * for its own (14 Dec 2026), and a tail with none that soon waited for the next
 * hour's sync. They are looked for here, and the reconcile still moves no turn,
 * because the hold's hour runs from the turn (leaveFindToDiscovery): moved up
 * at the settle, the turn would end the hold an hour sooner, and a discovery
 * stopped for that hour would leave the find unannounced for good.
 */
export function dueSameLookFinds(db: Database, now = unixNow()): FleetAircraft[] {
  const due = db
    .query(
      `SELECT uf.* FROM united_fleet uf
       WHERE uf.airline = 'UA' AND uf.starlink_status <> 'confirmed'
         AND (uf.next_check_after <= ? OR EXISTS (
           SELECT 1 FROM starlink_planes sp
           WHERE sp.TailNumber = uf.tail_number AND sp.airline = uf.airline
             AND sp.verified_wifi = 'Starlink'))
         AND (SELECT has_starlink FROM starlink_verification_log
              WHERE tail_number = uf.tail_number AND source = 'united' AND tail_confirmed = 1
                AND ${CLEAN_OBSERVATION_WHERE} AND checked_at <= ?
              ORDER BY checked_at DESC, id DESC LIMIT 1) = 1
       ORDER BY uf.next_check_after, uf.tail_number`
    )
    .all(now, now) as FleetAircraft[];
  return due.filter((p) => sameLook(db, p.tail_number, p.starlink_status, now)?.find != null);
}

/**
 * A tail no count includes whose two newest clean readings are Starlink: the
 * next reading is the one that can count it, so it waits only out the hour.
 */
function nextReadingMayCount(db: Database, tailNumber: string): boolean {
  const counted =
    db
      .query(
        `SELECT 1 FROM starlink_planes sp
         WHERE sp.TailNumber = ? AND sp.airline = 'UA' AND ${lastingEquippedSql("sp")}`
      )
      .get(tailNumber) != null;
  if (counted) return false;
  const newest = db
    .query(
      `SELECT has_starlink FROM starlink_verification_log
       WHERE tail_number = ? AND source = 'united' AND tail_confirmed = 1 AND ${CLEAN_OBSERVATION_WHERE}
       ORDER BY checked_at DESC, id DESC LIMIT 2`
    )
    .all(tailNumber) as { has_starlink: number }[];
  return newest.length === 2 && newest.every((r) => r.has_starlink === 1);
}

/** Put a tail's discovery turn off until `at`. Only the due time moves. */
export function postponeDiscoveryCheck(db: Database, tailNumber: string, at: number): void {
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(
    at,
    tailNumber
  );
}

/** Keep the tail's next discovery check from coming before `at`; a later one stands. */
export function holdDiscoveryCheckUntil(db: Database, tailNumber: string, at: number): void {
  db.query(
    "UPDATE united_fleet SET next_check_after = MAX(COALESCE(next_check_after, ?1), ?1) WHERE tail_number = ?2"
  ).run(at, tailNumber);
}

// How long discovery leaves a confirmed tail before looking again (±10%):
// updateFleetVerificationResult's own figure for a clean confirmed check.
const CONFIRMED_RECHECK_SECS = 7 * 24 * 3600;

/**
 * Put a confirmed tail's discovery re-check off by the interval a clean check
 * would have set, without making one: somebody else's check already answered
 * it. Only the due time moves; the row's verdict and stamps are untouched.
 */
export function deferConfirmedRecheck(db: Database, tailNumber: string): void {
  const jitter = (Math.random() - 0.5) * 0.2 * CONFIRMED_RECHECK_SECS;
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(
    unixNow() + CONFIRMED_RECHECK_SECS + jitter,
    tailNumber
  );
}

/**
 * The due tails, in the order discovery should spend its next checks.
 *
 * Never-checked tails first, then negatives, then confirmed ones; within each,
 * a tail held on our own sightings alone (sighted-tails.ts) after every listed
 * one. A row only the sheet's Future tab or the government's flight file holds
 * up is left out altogether (heldUnsightedSql): no listing and no sighting
 * yet, so no check of united.com is spent on it. Among due negatives a tail
 * bumped by name leads, then the family with the shortest
 * re-check interval: when the loop is behind (after an outage or a deploy)
 * the checks go where an install is likeliest instead of in sync order. The
 * loop is usually idle, so what mostly decides lag is next_check_after.
 *
 * `unsettledOnly` leaves out settled-Starlink tails and `listedOnly` sighted
 * ones, for a tick where the check budget is closed to their turns.
 */
export function getNextPlanesToVerify(
  db: Database,
  limit: number,
  airline: string,
  now = unixNow(),
  opts: { unsettledOnly?: boolean; listedOnly?: boolean } = {}
): FleetAircraft[] {
  const scope = [
    `AND NOT ${heldUnsightedSql("united_fleet", airline, "?1", ["sheet_future", "bts"])}`,
    opts.unsettledOnly ? `AND NOT ${settledStarlinkSql("united_fleet")}` : "",
    opts.listedOnly ? "AND sighting_only IS NOT 1" : "",
  ].join(" ");
  const due = db
    .query(`SELECT * FROM united_fleet WHERE next_check_after <= ?1 AND airline = ?2 ${scope}`)
    .all(now, airline) as FleetAircraft[];
  if (due.length <= 1) return due.slice(0, limit);

  const plan = due.some((p) => p.starlink_status === "negative")
    ? negativeRecheckPlan(db, airline, now)
    : null;
  // A tail held on our own sightings alone yields to listed tails of its standing.
  const key = (p: FleetAircraft) => ({
    rank: STATUS_RANK[p.starlink_status] ?? -1,
    sighted: p.sighting_only === 1 ? 1 : 0,
    bumped: p.discovery_priority >= BUMPED_PRIORITY ? 0 : 1,
    days:
      plan && p.starlink_status === "negative" ? plan.daysFor(p.tail_number, p.aircraft_type) : 0,
  });
  const keyed = due.map((p) => ({ p, k: key(p) }));
  keyed.sort(
    (a, b) =>
      a.k.rank - b.k.rank ||
      a.k.sighted - b.k.sighted ||
      a.k.bumped - b.k.bumped ||
      a.k.days - b.k.days ||
      b.p.discovery_priority - a.p.discovery_priority ||
      b.p.last_seen_at - a.p.last_seen_at
  );
  return keyed.slice(0, limit).map((x) => x.p);
}

// 10 consecutive errors with the 1h→24h backoff is ~6 days off the schedule —
// long enough to mean grounded/maintenance, short of the 20-attempt parked tier.
const RTS_STREAK_THRESHOLD = 10;
const RTS_GRACE_SECS = 7 * 24 * 3600;

/**
 * For a day after a ground-gap pull, an empty flight lookup is tried again this
 * soon, whatever the tail's run of empty lookups. The tail was just seen
 * flying, so it is not parked; its next flights may only be hours from showing
 * in the schedule. N37257 ran 20 empty lookups in its Miami fit and was then
 * looked up weekly, past its return. A lookup reads no united.com page.
 */
const GAP_PULL_LOOKUP_RETRY_SECS = 2 * 3600;

/**
 * An empty lookup inside that day. It adds nothing to the tail's run of
 * failures past the first: those retries would carry a tail that flies on to
 * ten failures within a day, and its next clean read would then open a week of
 * daily reads meant for a jet back from storage (RTS_STREAK_THRESHOLD). The
 * first is kept, since a count of 0 says the last look worked, and a tail the
 * sheet labels is then moved up at every hourly read (applySheetFitLabels).
 */
function gapPullRetry(
  prev: { gap_pulled_at?: number | null } | null,
  result: { noFlights?: boolean },
  now: number
): boolean {
  const pulledAt = prev?.gap_pulled_at ?? null;
  return result.noFlights === true && pulledAt !== null && now - pulledAt < DAY_SEC;
}

/** Discovery's wait after one of its checks, before the ±10% spread. */
function discoveryRecheckDelaySecs(
  db: Database,
  tailNumber: string,
  prev: {
    aircraft_type: string | null;
    check_attempts: number;
    airline: string | null;
    gap_pulled_at?: number | null;
  } | null,
  result: {
    starlinkStatus: StarlinkStatus;
    error?: string | null;
    noFlights?: boolean;
    needsMoreObs?: boolean;
    awaitingSettle?: boolean;
  },
  rtsUntil: number | null,
  now: number
): number {
  let nextCheckDelay: number;
  if (result.error) {
    const attempts = (prev?.check_attempts ?? 0) + 1;
    // 1h, 2h, 4h, 8h, max 24h — but 20+ consecutive failures means parked/stored,
    // and weekly is enough to catch a return to service.
    nextCheckDelay =
      attempts >= 20 ? 7 * 24 * 3600 : Math.min(24 * 3600, 3600 * 2 ** (attempts - 1));
    if (gapPullRetry(prev, result, now)) nextCheckDelay = GAP_PULL_LOOKUP_RETRY_SECS;
  } else if (result.needsMoreObs) {
    // Consensus is ambiguous/insufficient — re-check in ~36h so it converges
    // within a few days instead of waiting 7-14 days between observations.
    nextCheckDelay = UNSETTLED_RECHECK_SECS;
  } else if (result.starlinkStatus === "confirmed") {
    nextCheckDelay = 7 * 24 * 3600;
  } else if (result.starlinkStatus === "negative" && prev?.airline) {
    nextCheckDelay =
      negativeRecheckPlan(db, prev.airline, now).daysFor(tailNumber, prev.aircraft_type) * DAY_SEC;
  } else {
    nextCheckDelay = BASELINE_RECHECK_DAYS * DAY_SEC;
  }
  if (!result.error && result.starlinkStatus !== "confirmed" && rtsUntil && rtsUntil > now)
    nextCheckDelay = Math.min(nextCheckDelay, 24 * 3600);
  // A tail whose older reads still outvote one Starlink read settles
  // 'negative' here and would wait out the negative plan (N35407 waited 293
  // hours for its second read); an undecided one would wait a day and a half.
  if (!result.error && result.awaitingSettle)
    nextCheckDelay = Math.min(nextCheckDelay, AWAITING_SETTLE_RECHECK_SECS);
  if (
    !result.error &&
    result.starlinkStatus !== "confirmed" &&
    prev?.airline &&
    getSheetFitLabels(db, prev.airline).has(tailNumber)
  )
    nextCheckDelay = Math.min(nextCheckDelay, FIT_LABEL_RECHECK_SECS);
  return nextCheckDelay;
}

const jitteredRecheck = (delaySecs: number) => delaySecs + (Math.random() - 0.5) * 0.2 * delaySecs;

/**
 * The verifier has just made the first reading of a tail since the sheet
 * listed it, while discovery's turn for that tail is still due. The listing
 * moved that turn to now to buy one prompt reading, and this is it: left
 * alone, discovery read the same page again a minute later (N37540, 30 Nov
 * 2026), and its own pace then ran from the second reading. So discovery's
 * turn is set where its own check would have set it, from this reading, and
 * the listing's priority goes with it. It only puts a reading off.
 *
 * Nothing moves when discovery's turn is not yet due (its own pace stands),
 * when the reading failed or found another aircraft, when another reading of
 * the tail came after the listing (this one is not the listing's), or when
 * the consensus now differs from the roster's status (discovery's check is
 * what writes that change to the roster).
 * Returns the turn it set, or null.
 */
export function takeListingTurnFromVerifier(
  db: Database,
  tailNumber: string,
  now = unixNow()
): number | null {
  const row = db
    .query(
      `SELECT aircraft_type, check_attempts, rts_until, starlink_status, airline,
              next_check_after, sheet_bumped_at
       FROM united_fleet WHERE tail_number = ? AND airline = 'UA'`
    )
    .get(tailNumber) as {
    aircraft_type: string | null;
    check_attempts: number;
    rts_until: number | null;
    starlink_status: StarlinkStatus;
    airline: string | null;
    next_check_after: number | null;
    sheet_bumped_at: number | null;
  } | null;
  if (!row || row.sheet_bumped_at === null) return null;
  if ((row.next_check_after ?? 0) > now) return null;
  const since = db
    .query(
      `SELECT COUNT(*) AS n, MAX(CASE WHEN ${CLEAN_OBSERVATION_WHERE} AND tail_confirmed = 1
                                      THEN checked_at END) AS clean_at
       FROM starlink_verification_log
       WHERE tail_number = ? AND source = 'united' AND checked_at >= ?`
    )
    .get(tailNumber, row.sheet_bumped_at) as { n: number; clean_at: number | null };
  if (since.n !== 1 || since.clean_at === null) return null;
  const readAt = since.clean_at;
  const last = db
    .query(
      `SELECT has_starlink FROM starlink_verification_log
       WHERE tail_number = ? AND source = 'united' AND checked_at = ?`
    )
    .get(tailNumber, readAt) as { has_starlink: number };
  const consensus = computeWifiConsensus(db, tailNumber, {
    sources: OBSERVED_WIFI_SOURCES,
    airline: "UA",
  });
  const settled = consensusToFleetStatus(consensus.verdict);
  if (settled !== null && settled !== row.starlink_status) return null;
  const status = row.starlink_status;
  const delay = discoveryRecheckDelaySecs(
    db,
    tailNumber,
    row,
    {
      starlinkStatus: status,
      needsMoreObs: settled === null,
      awaitingSettle: last.has_starlink === 1 && status !== "confirmed",
    },
    // As discovery's own clean check after an error streak would take it.
    row.check_attempts >= RTS_STREAK_THRESHOLD ? now + RTS_GRACE_SECS : row.rts_until,
    now
  );
  const turn = readAt + jitteredRecheck(delay);
  db.query(
    "UPDATE united_fleet SET next_check_after = ?, discovery_priority = ? WHERE tail_number = ? AND airline = 'UA'"
  ).run(turn, calculateDiscoveryPriority(row.aircraft_type, status, tailNumber), tailNumber);
  return turn;
}

/** last_check_error of a tail whose turn passed without a check. */
const UNREAD_TURN = "Not checked: united.com refuses us";

/**
 * Discovery looked a due tail's flights up, and united.com, which is refusing
 * us, was not asked about it. The next turn comes where a check that changed
 * nothing would have put it, so the flights are looked up at their usual pace
 * (a jet leaving its fit line shows in them). No verdict, date or reading is
 * written, and the tail's check is still owed: see makeUnreadTurnsDue.
 *
 * The run of failed looks neither grows nor ends, so a jet back from storage
 * still gets its week of daily reads. It is never left at 0, which says that
 * the last look read the page: applySheetFitLabels would then move a labelled
 * tail up again at every hourly read.
 */
export function passUnreadTurn(
  db: Database,
  plane: FleetAircraft,
  opts: { awaitingSettle: boolean },
  now = unixNow()
): void {
  const delay = discoveryRecheckDelaySecs(
    db,
    plane.tail_number,
    { ...plane, airline: "UA" },
    {
      starlinkStatus: plane.starlink_status,
      needsMoreObs: plane.starlink_status !== "negative",
      awaitingSettle: opts.awaitingSettle,
    },
    plane.rts_until ?? null,
    now
  );
  db.query(
    `UPDATE united_fleet
     SET next_check_after = ?, check_attempts = MAX(check_attempts, 1), last_check_error = ?
     WHERE tail_number = ? AND airline = 'UA'`
  ).run(now + jitteredRecheck(delay), UNREAD_TURN, plane.tail_number);
}

/**
 * united.com answers again: every tail that passed a turn unread is due now,
 * not at its next turn, which for a tail without Starlink can be weeks away.
 * The check budget spreads the reads.
 */
export function makeUnreadTurnsDue(db: Database, now = unixNow()): void {
  db.query(
    `UPDATE united_fleet SET next_check_after = MIN(next_check_after, ?), last_check_error = NULL
     WHERE airline = 'UA' AND last_check_error = ?`
  ).run(now, UNREAD_TURN);
}

/**
 * Update fleet verification result
 */
export function updateFleetVerificationResult(
  db: Database,
  tailNumber: string,
  result: {
    starlinkStatus: StarlinkStatus;
    verifiedWifi: string | null;
    error?: string | null;
    /** The error is an empty flight lookup: no united.com page was read. */
    noFlights?: boolean;
    needsMoreObs?: boolean;
    /** This check read Starlink and the tail is not settled Starlink yet. */
    awaitingSettle?: boolean;
    /**
     * Another job's reading stands in for discovery's own check
     * (takeTurnFromSameLook). It says nothing of discovery's own checks: their
     * count of failures, the last error and the return-to-service week stay.
     */
    standIn?: boolean;
  },
  now = unixNow()
): void {
  const prev = db
    .query(
      "SELECT aircraft_type, check_attempts, rts_until, starlink_status, fleet, airline, gap_pulled_at FROM united_fleet WHERE tail_number = ?"
    )
    .get(tailNumber) as {
    aircraft_type: string | null;
    check_attempts: number;
    rts_until: number | null;
    starlink_status: string | null;
    fleet: string | null;
    airline: string | null;
    gap_pulled_at: number | null;
  } | null;

  // A long error streak clearing is a return-to-service: hold a tight re-check
  // window for a week so a retrofit isn't missed by the 14d negative cadence.
  const returnedToService =
    !result.error && !result.standIn && (prev?.check_attempts ?? 0) >= RTS_STREAK_THRESHOLD;
  const rtsUntil = returnedToService ? now + RTS_GRACE_SECS : (prev?.rts_until ?? null);

  const nextCheckAfter =
    now + jitteredRecheck(discoveryRecheckDelaySecs(db, tailNumber, prev, result, rtsUntil, now));

  const priority = calculateDiscoveryPriority(
    prev?.aircraft_type ?? null,
    result.starlinkStatus,
    tailNumber
  );

  if (result.error) {
    db.query(`
      UPDATE united_fleet
      SET check_attempts = CASE WHEN ? THEN MAX(check_attempts, 1) ELSE check_attempts + 1 END,
          last_check_error = ?,
          next_check_after = ?,
          discovery_priority = ?
      WHERE tail_number = ?
    `).run(
      gapPullRetry(prev, result, now) ? 1 : 0,
      result.error,
      nextCheckAfter,
      priority,
      tailNumber
    );
  } else {
    db.query(`
      UPDATE united_fleet
      SET starlink_status = ?,
          verified_wifi = ?,
          verified_at = ?,
          check_attempts = CASE WHEN ? THEN check_attempts ELSE 0 END,
          last_check_error = CASE WHEN ? THEN last_check_error ELSE NULL END,
          next_check_after = ?,
          discovery_priority = ?,
          rts_until = ?
      WHERE tail_number = ?
    `).run(
      result.starlinkStatus,
      result.verifiedWifi,
      now,
      result.standIn ? 1 : 0,
      result.standIn ? 1 : 0,
      nextCheckAfter,
      priority,
      rtsUntil,
      tailNumber
    );
    emitFleetStatusChange(prev, result.starlinkStatus);
  }
}

/**
 * Sync planes from starlink_planes table to united_fleet
 * Marks spreadsheet planes as confirmed Starlink
 */
export function syncSpreadsheetToFleet(db: Database, airline: string): number {
  let synced = 0;

  const listStmt = db.query(`
    SELECT TailNumber, aircraft, OperatedBy, fleet, verified_wifi
    FROM starlink_planes
    WHERE airline = ?
  `);
  const existsStmt = db.query(
    "SELECT id, starlink_status, fleet, airline, aircraft_type FROM united_fleet WHERE tail_number = ?"
  );
  // starlink_status follows verified_wifi (the consensus-driven column) so
  // retrofit transitions converge hourly instead of waiting 7-14d for discovery.
  // When verified_wifi is NULL (unverified) we leave status alone — avoids the
  // NULL→negative drag (3a41095). aircraft_type COALESCE so an empty sheet value
  // can't clobber a real FR24-sourced type.
  const updateStmt = db.query(`
    UPDATE united_fleet
    SET aircraft_type = COALESCE(?, aircraft_type),
        fleet = ?,
        operated_by = ?,
        verified_wifi = COALESCE(?, verified_wifi),
        starlink_status = CASE WHEN ? != 'unknown' THEN ? ELSE starlink_status END,
        sighting_only = NULL
    WHERE tail_number = ?
  `);
  const insertStmt = db.query(`
    INSERT INTO united_fleet (
      tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
      fleet, operated_by, starlink_status, verified_wifi, discovery_priority,
      next_check_after, airline
    ) VALUES (?, ?, 'spreadsheet', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const safeType = (t: string | null): string | null => {
    const s = t?.trim();
    return s && !/^unknown$/i.test(s) && normalizeAircraftType(s) !== "other" ? s : null;
  };

  // Defer metric emit until the transaction commits so DogStatsD never reports
  // a transition that gets rolled back.
  const transitions: Array<{
    prev: { starlink_status: string | null; fleet: string | null; airline: string | null };
    next: StarlinkStatus;
  }> = [];

  const sync = db.transaction(() => {
    // Read under the write lock, and the clock with it: a plane that the
    // previous deploy's process settles while this one waits is copied as it
    // stands now, and its reading isn't taken for one of the future, which
    // leaveFindToDiscovery would pass over and the find go unannounced.
    const now = unixNow();
    const spreadsheetPlanes = listStmt.all(airline) as Array<{
      TailNumber: string;
      aircraft: string;
      OperatedBy: string;
      fleet: string;
      verified_wifi: string | null;
    }>;
    for (const plane of spreadsheetPlanes) {
      // NULL verified_wifi means unverified — must map to 'unknown', not
      // 'negative'. The UPDATE CASE guard bootstraps unknown→this value, so
      // computing 'negative' here was dragging freshly-reset tails back every
      // hour before consensus could accumulate clean observations.
      const starlinkStatus = fleetStatusFromWifi(plane.verified_wifi);
      const type = safeType(plane.aircraft);

      const existing = existsStmt.get(plane.TailNumber) as {
        id: number;
        starlink_status: string | null;
        fleet: string | null;
        airline: string | null;
        aircraft_type: string | null;
      } | null;
      const rejected = fleetRejectReason(db, airline, plane.TailNumber, {
        aircraftType: type,
        isNew: !existing,
      });
      if (rejected) {
        recordFleetRejection(airline, plane.TailNumber, "spreadsheet", rejected);
        continue;
      }
      if (existing) {
        // A find a reading made is discovery's to write (leaveFindToDiscovery
        // says for how long); otherwise the status follows the listing.
        const status = leaveFindToDiscovery(
          db,
          airline,
          plane.TailNumber,
          existing.starlink_status,
          starlinkStatus,
          now
        )
          ? "unknown"
          : starlinkStatus;
        if (status !== "unknown" && existing.starlink_status !== status) {
          transitions.push({ prev: existing, next: status });
        }
        // The mainline tabs have no type column, so a listing's name there is a
        // copy. This sync also ends the daily fleet pull: writing the copy back
        // put an old, shorter name over the one FR24 had given minutes before,
        // and the hourly sheet read never saw the full one.
        const isCopy =
          plane.fleet === "mainline" && sameAircraftFamily(existing.aircraft_type, type);
        updateStmt.run(
          isCopy ? null : type,
          plane.fleet,
          plane.OperatedBy,
          plane.verified_wifi,
          status,
          status,
          plane.TailNumber
        );
      } else {
        const insertStatus = starlinkStatus;
        const priority = calculateDiscoveryPriority(type, insertStatus, plane.TailNumber);
        insertStmt.run(
          plane.TailNumber,
          type,
          now,
          now,
          plane.fleet,
          plane.OperatedBy,
          insertStatus,
          plane.verified_wifi,
          priority,
          now + 7 * 24 * 3600,
          airline
        );
        synced++;
      }
    }
  });
  sync.immediate();

  for (const t of transitions) emitFleetStatusChange(t.prev, t.next);

  return synced;
}

/**
 * Add a newly discovered Starlink plane to starlink_planes table
 * Called when discovery finds Starlink on a plane not in the spreadsheet
 */
export function addDiscoveredStarlinkPlane(
  db: Database,
  tailNumber: string,
  aircraftType: string | null,
  wifiProvider: string,
  operatedBy: string | null,
  fleet: string,
  opts: {
    airline: string;
    sheetGid?: string;
    dateFound?: string;
    /** Required — defaulting to 'observed' is exactly the rollout-cliff
     * fabrication path this field exists to prevent.
     * 'type_rule' = settled by a program rule, not observed on this tail:
     * no DateFound (a deploy-day batch would fabricate a rollout cliff in
     * rolloutSeries/installs30d) and no verified_* stamp (per-tail
     * verification hasn't happened; the verifier queue serves NULL
     * verified_at first, so these get real checks promptly).
     * 'community' = a curated list names the tail: DateFound is stamped (its
     * flyertalk_ gid keeps it off install surfaces) but verified_* stays NULL,
     * so the answer tier is "likely", never "verified". */
    evidence: "observed" | "type_rule" | "community";
  }
): void {
  // Runtime guard too: ad-hoc callers (bun -e, untyped scripts) bypass tsc,
  // and a silently-defaulted 'observed' is the fabrication path.
  if (!["observed", "type_rule", "community"].includes(opts.evidence)) {
    throw new Error(
      `addDiscoveredStarlinkPlane(${tailNumber}): opts.evidence must be "observed", "type_rule" or "community"`
    );
  }

  // Check if already in starlink_planes
  const existing = db.query("SELECT id FROM starlink_planes WHERE TailNumber = ?").get(tailNumber);
  if (existing) return;

  const typeRule = opts.evidence === "type_rule";
  const unverified = opts.evidence !== "observed";
  const gid = opts.sheetGid ?? (typeRule ? "type_deterministic" : "discovery");
  const today = new Date().toISOString().split("T")[0];
  const now = unixNow();

  db.query(`
    INSERT INTO starlink_planes (
      aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet,
      verified_wifi, verified_at, starlink_settled_at, airline
    ) VALUES (?, 'StrLnk', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    flownType(opts.airline, aircraftType || null),
    gid,
    gid,
    typeRule ? null : (opts.dateFound ?? today),
    tailNumber,
    (opts.airline === "AS" ? alaskaOperator(db, tailNumber) : null) ??
      (operatedBy || (AIRLINES[opts.airline]?.name ?? opts.airline)),
    fleet,
    unverified ? null : wifiProvider,
    unverified ? null : now,
    !unverified && wifiProvider === "Starlink" ? now : null,
    opts.airline
  );
}

/**
 * Get fleet discovery statistics
 */
// Community-list confirmations carry no verified stamp; "verified_starlink"
// must not count them.
const COMMUNITY_UNVERIFIED_AIRLINES = new Set<string>(
  Object.values(AIRLINES)
    .filter((a) => a.communitySource)
    .map((a) => a.code)
);

/**
 * The checker's progress over the programme roster, so its total is the one
 * every page prints. Tails the roster carries outside the programme are still
 * checked; they are counted apart rather than folded into the total.
 */
export function getFleetDiscoveryStats(db: Database, airline: AirlineFilter): FleetDiscoveryStats {
  const roster = fleetRoster(db, airline);
  const programme = programmeRoster(db, airline);
  const withStatus = (status: string) =>
    programme.filter((t) => t.starlink_status === status).length;
  const stats = {
    total_fleet: programme.length,
    outside_programme: roster.length - programme.length,
    verified_starlink: programme.filter(
      (t) =>
        t.starlink_status === "confirmed" &&
        !(COMMUNITY_UNVERIFIED_AIRLINES.has(t.airline) && t.verified_wifi === null)
    ).length,
    verified_non_starlink: withStatus("negative"),
    pending_verification: withStatus("unknown"),
  };

  const q2 = withAirline(
    `SELECT COUNT(*) as count FROM united_fleet uf
     WHERE uf.starlink_status = 'confirmed'
       AND NOT EXISTS (SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = uf.tail_number)`,
    airline,
    "uf"
  );
  const discovered = db.query(q2.sql).get(...q2.params) as { count: number };

  const q3 = withAirline(
    `SELECT tail_number, aircraft_type, verified_wifi, verified_at, first_seen_source
     FROM united_fleet
     WHERE starlink_status = 'confirmed' AND verified_at > ?`,
    airline,
    "",
    [unixNow() - 7 * 24 * 3600]
  );
  const recentDiscoveries = db
    .query(`${q3.sql} ORDER BY verified_at DESC LIMIT 10`)
    .all(...q3.params) as Array<{
    tail_number: string;
    aircraft_type: string | null;
    verified_wifi: string | null;
    verified_at: number | null;
    first_seen_source: FleetSource;
  }>;

  return {
    ...stats,
    discovered_not_in_spreadsheet: discovered.count || 0,
    recent_discoveries: recentDiscoveries,
  };
}

export function getConfirmedFleetTails(
  db: Database,
  airline?: AirlineFilter
): Array<{
  tail_number: string;
  aircraft_type: string | null;
  verified_wifi: string | null;
  verified_at: number | null;
  first_seen_source: string;
  fleet: string;
  operated_by: string | null;
}> {
  const q = withAirline(
    `SELECT tail_number, aircraft_type, verified_wifi, verified_at, first_seen_source, fleet, operated_by
     FROM united_fleet
     WHERE starlink_status = 'confirmed'`,
    airline
  );
  return db.query(`${q.sql} ORDER BY verified_at DESC`).all(...q.params) as ReturnType<
    typeof getConfirmedFleetTails
  >;
}

/**
 * Every unread tail. `counted` marks the ones getFleetDiscoveryStats'
 * pending_verification counts, by its own rule: unknown tails of the
 * programme roster. The rest are a sighting-only row off the roster, or a
 * tail outside the programme, so a caller that splits the counted ones adds
 * back up to that total. A row only the government's flight file holds up
 * (bts-tails.ts) is left out unless it counts: no read is due for it.
 */
export function getPendingFleetTails(
  db: Database,
  airline: AirlineFilter
): Array<{
  tail_number: string;
  aircraft_type: string | null;
  verified_at: number | null;
  last_check_error: string | null;
  sighting_only: number | null;
  counted: boolean;
}> {
  const counted = new Set(
    programmeRoster(db, airline)
      .filter((t) => t.starlink_status === "unknown")
      .map((t) => t.tail_number)
  );
  const q = withAirline(
    `SELECT tail_number, aircraft_type, verified_at, last_check_error, sighting_only,
            ${heldUnsightedSql("united_fleet", "UA", "CAST(strftime('%s', 'now') AS INTEGER)", ["bts"])} AS held
     FROM united_fleet
     WHERE starlink_status = 'unknown'`,
    airline
  );
  const rows = db.query(`${q.sql} ORDER BY verified_at ASC NULLS FIRST`).all(...q.params) as Array<
    Omit<ReturnType<typeof getPendingFleetTails>[number], "counted"> & { held: number }
  >;
  return rows
    .map(({ held, ...r }) => ({ ...r, counted: counted.has(r.tail_number), held }))
    .filter((r) => r.counted || r.held !== 1)
    .map(({ held: _, ...r }) => r);
}

/**
 * Map ship numbers → tail numbers. United.com shows ship numbers (#3237) for
 * mainline flights instead of registrations; this lets the verifier resolve them.
 */
export function getShipToTailMap(db: Database): Map<string, string> {
  const rows = db
    .query("SELECT ship_number, tail_number FROM united_fleet WHERE ship_number IS NOT NULL")
    .all() as Array<{ ship_number: string; tail_number: string }>;
  return new Map(rows.map((r) => [r.ship_number, r.tail_number]));
}

/** Rows whose ship number actually changed — 0 for an unknown tail or a
 * re-sync of the same value, so callers can tell "fetched" from "changed".
 * Null takes the number away. */
export function updateShipNumber(
  db: Database,
  tailNumber: string,
  shipNumber: string | null
): number {
  return db
    .query("UPDATE united_fleet SET ship_number = ? WHERE tail_number = ? AND ship_number IS NOT ?")
    .run(shipNumber, tailNumber, shipNumber).changes;
}

// ============ /fleet page aggregation ============

const CARRIER_NAMES = ["SkyWest", "Republic", "Mesa", "GoJet"] as const;
const UNATTRIBUTED_CARRIER = "Unattributed";

function normalizeCarrier(op: string | null): string | null {
  const lower = (op || "").toLowerCase();
  for (const name of CARRIER_NAMES) {
    if (lower.includes(name.toLowerCase())) return name;
  }
  return null;
}

export function bodyClassOf(family: string): BodyClass {
  if (/^(A330|A350|A380|B747|B767|B777|B787)/.test(family)) return "widebody";
  if (/^(B717|B737|B757|A220|A318|A319|A320|A321)/.test(family)) return "narrowbody";
  if (/^(E170|E175|E190|ERJ|CRJ)/.test(family)) return "regional";
  return "narrowbody"; // safer default for unknowns than inflating regional
}

// Per database: an app over a second database (every write-path test builds
// one) must never be served the first one's families.
const fleetPageCache = new WeakMap<Database, Map<string, { data: FleetPageData; at: number }>>();
const FLEET_PAGE_TTL_MS = 60_000;

/**
 * Aggregate all data needed for the /fleet page in a single pass.
 * Returns families (sorted by Starlink penetration desc), express carrier
 * leaderboard, body-class provider split, live-airborne pulse with a
 * 30-min-bucketed sparkline, and the full tail list. Memoized for 60s.
 */
export function getFleetPageData(
  db: Database,
  airline?: AirlineFilter,
  opts: { withPartners?: boolean } = {}
): FleetPageData {
  const now = Date.now();
  const key = `${filterKey(airline)}${opts.withPartners ? "+partners" : ""}`;
  let perDb = fleetPageCache.get(db);
  if (!perDb) {
    perDb = new Map();
    fleetPageCache.set(db, perDb);
  }
  const cached = perDb.get(key);
  if (cached && now - cached.at < FLEET_PAGE_TTL_MS) {
    return cached.data;
  }
  const data = computeFleetPageData(db, airline, opts.withPartners ?? false);
  perDb.set(key, { data, at: now });
  return data;
}

/** Rebuild getFleetPageData's entry if it is missing or expires within
 * `withinMs`, so a timer pays for the pass, not a request. Says whether it did. */
export function warmFleetPageData(
  db: Database,
  airline: AirlineFilter | undefined,
  opts: { withPartners?: boolean },
  withinMs: number
): boolean {
  const now = Date.now();
  const key = `${filterKey(airline)}${opts.withPartners ? "+partners" : ""}`;
  const cached = fleetPageCache.get(db)?.get(key);
  if (cached && now - cached.at < FLEET_PAGE_TTL_MS - withinMs) return false;
  const data = computeFleetPageData(db, airline, opts.withPartners ?? false);
  let perDb = fleetPageCache.get(db);
  if (!perDb) {
    perDb = new Map();
    fleetPageCache.set(db, perDb);
  }
  perDb.set(key, { data, at: now });
  return true;
}

/** Replace an airline's install-pipeline rows, per segment, so types dropped
 * from the sheet don't linger as stale rows. `wholeAirline` also drops
 * segments the new rows don't mention — for a single-page source that is
 * always fetched whole, where a vanished segment is real, not a failed tab. */
export function replaceFleetProgress(
  db: Database,
  airline: string,
  rows: Array<Omit<FleetProgressRow, "airline" | "fetched_at">>,
  opts: { wholeAirline?: boolean } = {}
): void {
  const now = unixNow();
  db.transaction(() => {
    if (opts.wholeAirline) {
      db.query("DELETE FROM fleet_progress WHERE airline = ?").run(airline);
    }
    for (const segment of new Set(rows.map((r) => r.segment))) {
      db.query("DELETE FROM fleet_progress WHERE airline = ? AND segment = ?").run(
        airline,
        segment
      );
    }
    for (const r of rows) {
      db.query(`
        INSERT INTO fleet_progress
          (airline, segment, type_code, total, starlink_complete, in_mod, verification_needed,
           sheet_updated, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        airline,
        r.segment,
        r.type_code,
        r.total,
        r.starlink_complete,
        r.in_mod,
        r.verification_needed,
        r.sheet_updated,
        now
      );
    }
  })();
}

/** Note when each stored pipeline row was read, before a write that may remove
 * it: insertPipelineEvents asks when a tail was last in a state. */
export function rememberPipelineStates(db: Database, airline: string): void {
  db.query(`
    INSERT INTO pipeline_last_seen (airline, tail, state, seen_at)
    SELECT airline, tail, state, fetched_at FROM fleet_progress_tails WHERE airline = ?
    ON CONFLICT(airline, tail, state) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)
  `).run(airline);
}

/** Replace one segment's per-tail pipeline rows, all but those of `keep`: tails
 * whose state this read could not settle. A kept row keeps its fetched_at, so
 * readers that limit its age still do. */
export function replaceFleetProgressTails(
  db: Database,
  airline: string,
  segment: string,
  rows: Array<Omit<FleetProgressTailRow, "airline" | "fetched_at">>,
  keep: readonly string[] = []
): void {
  const now = unixNow();
  db.transaction(() => {
    rememberPipelineStates(db, airline);
    db.query(
      `DELETE FROM fleet_progress_tails
       WHERE airline = ? AND segment = ? AND tail NOT IN (SELECT value FROM json_each(?))`
    ).run(airline, segment, JSON.stringify(keep));
    for (const r of rows) {
      db.query(`
        INSERT OR REPLACE INTO fleet_progress_tails
          (airline, segment, type_code, tail, state, mod_location, sheet_updated, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        airline,
        r.segment,
        r.type_code,
        r.tail,
        r.state,
        r.mod_location,
        r.sheet_updated,
        now
      );
    }
  })();
}

export function getFleetProgressTails(
  db: Database,
  airline?: AirlineFilter
): FleetProgressTailRow[] {
  const q = withAirline(
    `SELECT airline, segment, type_code, tail, state, mod_location, sheet_updated, fetched_at
     FROM fleet_progress_tails WHERE 1=1`,
    airline
  );
  const rows = db
    .query(`${q.sql} ORDER BY segment, state, type_code, tail`)
    .all(...q.params) as FleetProgressTailRow[];
  return rows.map((r) => ({ ...r, mod_location: workbookStation(r.mod_location) }));
}

/** A tail that some read had in a state this recently has not newly come to it. */
const PIPELINE_AWAY_SECS = 30 * DAY_SEC;

const PIPELINE_EVENT_STATES: Record<PipelineEventRow["event"], FleetProgressTailState[]> = {
  queued: ["scheduled", "in_mod", "verification_needed"],
  entered_mod: ["in_mod"],
  to_verification: ["verification_needed"],
};

/** Record pipeline transitions, skipping any that is no news: the same (tail,
 * event) was recorded in the last 14 days, or a read had the tail there within
 * PIPELINE_AWAY_SECS. A tail that a read misses is not told again when the
 * next one has it back, however long ago it first came. */
export function insertPipelineEvents(
  db: Database,
  airline: string,
  events: Array<Omit<PipelineEventRow, "airline" | "observed_at">>
): number {
  const now = unixNow();
  const cutoff = now - 14 * DAY_SEC;
  let inserted = 0;
  db.transaction(() => {
    for (const e of events) {
      const dupe = db
        .query(
          "SELECT 1 FROM pipeline_events WHERE airline = ? AND tail = ? AND event = ? AND observed_at > ?"
        )
        .get(airline, e.tail, e.event, cutoff);
      if (dupe) continue;
      const wasThere = db
        .query(
          `SELECT 1 FROM pipeline_last_seen
           WHERE airline = ? AND tail = ? AND seen_at > ?
             AND state IN (SELECT value FROM json_each(?))`
        )
        .get(
          airline,
          e.tail,
          now - PIPELINE_AWAY_SECS,
          JSON.stringify(PIPELINE_EVENT_STATES[e.event])
        );
      if (wasThere) continue;
      db.query(`
        INSERT INTO pipeline_events (airline, tail, type_code, segment, event, mod_location, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(airline, e.tail, e.type_code, e.segment, e.event, e.mod_location, now);
      inserted++;
    }
  })();
  return inserted;
}

export function getPipelineEvents(
  db: Database,
  airline?: AirlineFilter,
  limit = 12
): PipelineEventRow[] {
  const q = withAirline(
    `SELECT airline, tail, type_code, segment, event, mod_location, observed_at
     FROM pipeline_events WHERE 1=1`,
    airline
  );
  const rows = db
    .query(`${q.sql} ORDER BY observed_at DESC, tail LIMIT ?`)
    .all(...q.params, limit) as PipelineEventRow[];
  return rows.map((r) => ({ ...r, mod_location: workbookStation(r.mod_location) }));
}

// Movements feed: sheet-observed transitions merged with newly counted planes
// (the same filtered source, and tier, the homepage installs feed uses). News,
// not archive: 14 days or 10 rows, whichever cuts first.
const MOVEMENTS_WINDOW_DAYS = 14;
const MOVEMENTS_MAX_ROWS = 10;

export function computeFleetMovements(db: Database, airline?: AirlineFilter): FleetMovement[] {
  const cutoffIso = new Date(Date.now() - MOVEMENTS_WINDOW_DAYS * 86400_000)
    .toISOString()
    .slice(0, 10);
  const fromEvents: FleetMovement[] = getPipelineEvents(db, airline, 12).map((e) => ({
    date: new Date(e.observed_at * 1000).toISOString().slice(0, 10),
    tail: e.tail,
    type_code: e.type_code,
    kind: e.event,
    mod_location: e.mod_location,
  }));
  const fromInstalls: FleetMovement[] = airline
    ? getRecentInstalls(db, airline, 8)
        .map((i) => ({
          date: (i.DateFound ?? "").slice(0, 10),
          tail: i.TailNumber,
          type_code: i.Aircraft,
          kind: i.tier === "verified" ? ("confirmed" as const) : ("listed" as const),
          mod_location: null,
        }))
        .filter((m) => m.date >= cutoffIso)
    : [];
  const merged = [...fromEvents, ...fromInstalls].filter((m) => m.date >= cutoffIso);
  // A transition and a counted row landing the same day for one tail would
  // say the same thing twice — the counted row wins.
  const counted = (m: FleetMovement) => m.kind === "confirmed" || m.kind === "listed";
  const countedSameDay = new Set(merged.filter(counted).map((m) => `${m.tail}|${m.date}`));
  return merged
    .filter((m) => counted(m) || !countedSameDay.has(`${m.tail}|${m.date}`))
    .sort((a, b) => b.date.localeCompare(a.date) || a.tail.localeCompare(b.tail))
    .slice(0, MOVEMENTS_MAX_ROWS);
}

export function getFleetProgress(db: Database, airline?: AirlineFilter): FleetProgressRow[] {
  const q = withAirline(
    `SELECT airline, segment, type_code, total, starlink_complete, in_mod, verification_needed,
            sheet_updated, fetched_at
     FROM fleet_progress WHERE 1=1`,
    airline
  );
  return db.query(`${q.sql} ORDER BY segment, type_code`).all(...q.params) as FleetProgressRow[];
}

/** Keep one dated chart's rows for good. A re-read of a chart date already
 * kept replaces that date's rows, so a correction Alaska makes without moving
 * its "last updated" line reaches /timeline; the date's first-stored time
 * stays. Only a chart that passed its bounds gets here (alaska-tracker.ts). */
export function recordChartReading(
  db: Database,
  airline: string,
  chartDate: string,
  rows: ReadonlyArray<
    Pick<FleetProgressRow, "segment" | "type_code" | "total" | "starlink_complete">
  >
): void {
  db.transaction(() => {
    const kept = db
      .query(
        "SELECT MIN(first_stored_at) AS t FROM fleet_progress_history WHERE airline = ? AND chart_date = ?"
      )
      .get(airline, chartDate) as { t: number | null } | null;
    const firstStored = kept?.t ?? unixNow();
    db.query("DELETE FROM fleet_progress_history WHERE airline = ? AND chart_date = ?").run(
      airline,
      chartDate
    );
    for (const r of rows) {
      if (r.type_code === "Totals") continue;
      db.query(`
        INSERT OR REPLACE INTO fleet_progress_history
          (airline, segment, type_code, chart_date, total, starlink_complete, first_stored_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(airline, r.segment, r.type_code, chartDate, r.total, r.starlink_complete, firstStored);
    }
  })();
}

export interface ChartHistoryRow {
  segment: string;
  type_code: string;
  chart_date: string;
  total: number | null;
  starlink_complete: number | null;
}

/** Every kept chart row of an airline, oldest chart first. */
export function getChartHistory(db: Database, airline: string): ChartHistoryRow[] {
  if (!tableExists(db, "fleet_progress_history")) return [];
  return db
    .query(
      `SELECT segment, type_code, chart_date, total, starlink_complete
       FROM fleet_progress_history WHERE airline = ? ORDER BY chart_date, segment, type_code`
    )
    .all(airline) as ChartHistoryRow[];
}

/** Replace the FAA registry slice with the latest pull (full refresh, one transaction). */
export function replaceFaaRegistry(
  db: Database,
  rows: Array<Omit<FaaRegistryRow, "last_refreshed">>
): void {
  const now = unixNow();
  db.transaction(() => {
    db.query("DELETE FROM faa_registry").run();
    for (const r of rows) {
      db.query(`
        INSERT INTO faa_registry
          (tail_number, mode_s_hex, serial, year_mfr, faa_status, registrant, faa_model,
           expiration_date, dereg_date, last_refreshed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        r.tail_number,
        r.mode_s_hex,
        r.serial,
        r.year_mfr,
        r.faa_status,
        r.registrant,
        r.faa_model,
        r.expiration_date,
        r.dereg_date,
        now
      );
    }
  })();
}

export function replaceStarlinkPrefixes(
  db: Database,
  rows: ReadonlyArray<{ cidr: string; lo: bigint; hi: bigint; v6: boolean }>
): void {
  const now = unixNow();
  db.transaction(() => {
    db.query("DELETE FROM starlink_prefixes").run();
    for (const r of rows) {
      db.query(
        "INSERT OR REPLACE INTO starlink_prefixes (cidr, lo, hi, v6, fetched_at) VALUES (?, ?, ?, ?, ?)"
      ).run(r.cidr, r.lo.toString(), r.hi.toString(), r.v6 ? 1 : 0, now);
    }
  })();
}

export function getStarlinkPrefixes(
  db: Database
): Array<{ cidr: string; lo: bigint; hi: bigint; v6: boolean }> {
  const rows = db.query("SELECT cidr, lo, hi, v6 FROM starlink_prefixes").all() as Array<{
    cidr: string;
    lo: string;
    hi: string;
    v6: number;
  }>;
  return rows.map((r) => ({ cidr: r.cidr, lo: BigInt(r.lo), hi: BigInt(r.hi), v6: r.v6 === 1 }));
}

export interface PassengerReportInsert {
  dedupe_key: string;
  in_geofeed: boolean;
  source: string;
  outcome: string;
  claimed_flight: string | null;
  claimed_tail: string | null;
  claimed_date: string | null;
  airborne_match: boolean;
}

/** `ip` is NOT NULL from the original schema, so it gets "" rather than the
 * address; router_id and ua_hash are left NULL. */
export function recordPassengerReport(db: Database, r: PassengerReportInsert): void {
  db.query(`
    INSERT INTO passenger_reports
      (reported_at, ip, ip_prefix, in_geofeed, source, outcome,
       claimed_flight, claimed_tail, claimed_date, airborne_match)
    VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    unixNow(),
    r.dedupe_key,
    r.in_geofeed ? 1 : 0,
    r.source,
    r.outcome,
    r.claimed_flight,
    r.claimed_tail,
    r.claimed_date,
    r.airborne_match ? 1 : 0
  );
}

/**
 * Blanks dedupe keys that have outlived the window they exist for. The range
 * matches only the keyed hashes ("h:…"), so rows written before hashing, whose
 * ip_prefix is a readable "v4:…"/"v6:…" prefix, are left exactly as they are.
 */
export function expirePassengerDedupeKeys(
  db: Database,
  windowSec: number,
  nowSec = unixNow()
): number {
  return db
    .query(
      `UPDATE passenger_reports SET ip_prefix = ''
       WHERE ip_prefix >= 'h:' AND ip_prefix < 'h;' AND reported_at <= ?`
    )
    .run(nowSec - windowSec).changes;
}

export function isFlightAirborne(
  db: Database,
  variants: readonly string[],
  nowSec = unixNow()
): boolean {
  if (variants.length === 0) return false;
  const ph = placeholders(variants);
  return (
    db
      .query(
        `SELECT 1 FROM upcoming_flights
         WHERE flight_number IN (${ph}) AND departure_time <= ? AND arrival_time >= ?
         LIMIT 1`
      )
      .get(...variants, nowSec, nowSec) !== null
  );
}

/** Per-(network, source) dedupe window: one network's reports count once,
 * without letting the page-load probe row swallow a later manual submission
 * from the same client. What a report claims (flight, tail, date) is the
 * caller's word and is no part of the key: a new claim is not a new report. */
export function passengerReportSeenRecently(
  db: Database,
  dedupeKey: string,
  source: string,
  windowSec: number
): boolean {
  const since = unixNow() - windowSec;
  const row = db
    .query(
      `SELECT 1 FROM passenger_reports
       WHERE ip_prefix = ? AND reported_at > ? AND source = ?
       LIMIT 1`
    )
    .get(dedupeKey, since, source);
  return row !== null;
}

/** Reports stored since `sinceSec`, from every network together. */
export function passengerReportsSince(db: Database, sinceSec: number): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM passenger_reports WHERE reported_at > ?")
    .get(sinceSec) as { n: number };
  return row.n;
}

/** Drops the oldest rows past the newest `keep`. Nothing reads a row once it
 * is a day old, so the oldest are the ones no reader can miss. */
export function prunePassengerReports(db: Database, keep: number): number {
  return db
    .query(
      `DELETE FROM passenger_reports WHERE id <= (
         SELECT id FROM passenger_reports ORDER BY id DESC LIMIT 1 OFFSET ?
       )`
    )
    .run(keep).changes;
}

/** Upsert anchors keyed by (airline, metric, as-of date) — editing SEED_ANCHORS
 * and redeploying is the whole correction story, no manual SQL. */
export function seedFleetAnchors(
  db: Database,
  rows: Array<Omit<FleetAnchorRow, "added_at">>
): void {
  const now = unixNow();
  db.transaction(() => {
    for (const r of rows) {
      db.query(`
        INSERT INTO fleet_anchors
          (airline, as_of_date, scope, metric, value, source_form, source_url, added_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(airline, metric, as_of_date) DO UPDATE SET
          scope = excluded.scope,
          value = excluded.value,
          source_form = excluded.source_form,
          source_url = excluded.source_url
      `).run(r.airline, r.as_of_date, r.scope, r.metric, r.value, r.source_form, r.source_url, now);
    }
  })();
}

export function getFleetAnchors(db: Database, airline?: AirlineFilter): FleetAnchorRow[] {
  const q = withAirline(
    `SELECT airline, as_of_date, scope, metric, value, source_form, source_url, added_at
     FROM fleet_anchors WHERE 1=1`,
    airline
  );
  return db.query(`${q.sql} ORDER BY as_of_date DESC, metric`).all(...q.params) as FleetAnchorRow[];
}

/** Record filings not seen before; returns only the newly inserted ones. */
export function recordSecFilings(
  db: Database,
  filings: Array<Omit<SecFilingRow, "seen_at">>
): Array<Omit<SecFilingRow, "seen_at">> {
  const now = unixNow();
  const fresh: Array<Omit<SecFilingRow, "seen_at">> = [];
  db.transaction(() => {
    for (const f of filings) {
      const result = db
        .query(`
          INSERT OR IGNORE INTO sec_filings_seen
            (accession, cik, company, form, filed_date, primary_doc_url, seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(f.accession, f.cik, f.company, f.form, f.filed_date, f.primary_doc_url, now);
      if (result.changes > 0) fresh.push(f);
    }
  })();
  return fresh;
}

export function getFaaRegistryByTail(db: Database, tail: string): FaaRegistryRow | null {
  return (
    (db
      .query("SELECT * FROM faa_registry WHERE tail_number = ?")
      .get(tail) as FaaRegistryRow | null) ?? null
  );
}

/** Replace one month's BTS aggregates in a single transaction. */
export function replaceBtsMonth(db: Database, month: string, agg: BtsMonthAggregates): void {
  const now = unixNow();
  db.transaction(() => {
    db.query("DELETE FROM bts_monthly_operators WHERE month = ?").run(month);
    db.query("DELETE FROM bts_monthly_tails WHERE month = ?").run(month);
    db.query("DELETE FROM bts_monthly_routes WHERE month = ?").run(month);
    db.query("DELETE FROM bts_monthly_flights WHERE month = ?").run(month);
    for (const o of agg.operators) {
      db.query(`
        INSERT INTO bts_monthly_operators (month, op_carrier, flights, performed, distinct_tails, ingested_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(month, o.op_carrier, o.flights, o.performed, o.distinct_tails, now);
    }
    for (const t of agg.tails) {
      db.query(`
        INSERT INTO bts_monthly_tails (month, tail_number, op_carrier, departures)
        VALUES (?, ?, ?, ?)
      `).run(month, t.tail_number, t.op_carrier, t.departures);
    }
    for (const r of agg.routes) {
      db.query(`
        INSERT INTO bts_monthly_routes (month, origin, dest, performed)
        VALUES (?, ?, ?, ?)
      `).run(month, r.origin, r.dest, r.performed);
    }
    for (const f of agg.flights) {
      db.query(`
        INSERT INTO bts_monthly_flights (month, flight_number, op_carrier, flights)
        VALUES (?, ?, ?, ?)
      `).run(month, f.flight_number, f.op_carrier, f.flights);
    }
  })();
}

export const btsFlightsHeld = (db: Database): boolean =>
  db.query("SELECT 1 FROM bts_monthly_flights LIMIT 1").get() !== null;

export function getBtsIngestedMonths(db: Database): string[] {
  return (
    db
      .query("SELECT DISTINCT month FROM bts_monthly_operators ORDER BY month DESC")
      .all() as Array<{ month: string }>
  ).map((r) => r.month);
}

export function getFleetTailsWithStatus(
  db: Database,
  airline: string
): Array<{ tail_number: string; starlink_status: string }> {
  return db
    .query("SELECT tail_number, starlink_status FROM united_fleet WHERE airline = ?")
    .all(airline) as Array<{ tail_number: string; starlink_status: string }>;
}

/** A regular check this close is not worth a ground-gap check. */
const GAP_PULL_MIN_LEAD_SECS = DAY_SEC;

/**
 * SQL: no listing of the tail stands, from the sheet, a count or our own
 * fit-line listing: our reads alone decide it. A jet on that last one is
 * counted already (fit-line-listing.ts). Its first flight back is most often
 * the ferry, where united.com still names the old provider, and that read
 * would take the count away: it keeps the pace it has without a fit's.
 */
function unlistedSql(tailExpr: string, airlineExpr: string): string {
  return `NOT EXISTS (
      SELECT 1 FROM starlink_planes _ul
      WHERE _ul.TailNumber = ${tailExpr} AND _ul.airline = ${airlineExpr}
        AND (${independentListingSql("_ul")} OR ${lastingEquippedSql("_ul")}
             OR _ul.sheet_gid IS '${FIT_LINE_GID}')
    )`;
}

/**
 * Negative tails the sheet doesn't list that are in a Starlink fit: by the
 * sheet's own note on the tail's row (one that stands and whose visit has
 * begun; a doubted "SL?" too), or by United's progress sheet. When one flies
 * again it is the likeliest find a ground-gap check can make. A listed tail is
 * left out: the listing times its reads, and sooner reads of listed tails wait
 * on the owner's word on united.com's terms.
 */
export function fitReturnTails(db: Database, airline: string, now = unixNow()): Set<string> {
  const today = utcToday(now * 1000);
  const rows = db
    .query(
      `SELECT uf.tail_number FROM united_fleet uf
       WHERE uf.airline = ?1 AND uf.starlink_status = 'negative'
         AND (EXISTS (
               SELECT 1 FROM sheet_mod_notes n
               WHERE n.tail_number = uf.tail_number AND n.airline = uf.airline
                 AND n.started <= ?2 AND ${modNoteStandsSql("n", "?2")}
             )
             OR EXISTS (
               SELECT 1 FROM fleet_progress_tails
               WHERE tail = uf.tail_number AND airline = uf.airline
                 AND ${PIPELINE_STATE_SQL} AND fetched_at >= ?3
             ))
         AND ${unlistedSql("uf.tail_number", "uf.airline")}`
    )
    .all(airline, today, now - PIPELINE_FRESH_SECS) as { tail_number: string }[];
  return new Set(rows.map((r) => r.tail_number));
}

/**
 * Stamp the tails an ADS-B sweep saw airborne, and pull forward the discovery
 * check of a negative tail seen again after a ground gap (the stretch a
 * retrofit needs). Returns the tails pulled forward.
 *
 * This is scheduling only: the sweep still decides nothing about wifi. Pulls
 * are capped per rolling day at the share of the budget the interval plan
 * leaves unspent, and go only to tails whose family is being retrofitted or
 * that the pipeline names, so the allowance is not used up on maintenance
 * visits of families with no programme. A silence the sweeps did not cover is
 * ignored, so an aggregator outage cannot queue the fleet, and a tail's first
 * sighting only sets the stamp.
 *
 * A fit return (fitReturnTails) goes first, and may take the part of the
 * allowance the others leave (fitReturnReserve). It is the one tail whose
 * first sighting is a return: the fit began before its silence could be
 * stamped (N37257, at Miami from 2 Nov, before the first stamp on 23 Nov), so
 * its silence runs from the first sweep on record.
 */
export function recordAirborneSightings(
  db: Database,
  airline: string,
  airborneTails: readonly string[],
  now: number,
  sweepIntervalSecs: number
): string[] {
  if (airborneTails.length === 0) return [];
  const seen = new Set(airborneTails);
  const sighted = (
    db
      .query(
        `SELECT tail_number, aircraft_type, starlink_status, next_check_after, adsb_last_airborne
         FROM united_fleet WHERE airline = ?`
      )
      .all(airline) as Array<{
      tail_number: string;
      aircraft_type: string | null;
      starlink_status: string | null;
      next_check_after: number;
      adsb_last_airborne: number | null;
    }>
  ).filter((r) => seen.has(r.tail_number));
  // Asked only when a sighted tail could be a return: one seen within the gap
  // is none, whatever names it.
  const fitReturns = sighted.some(
    (r) =>
      r.starlink_status === "negative" &&
      (r.adsb_last_airborne === null || now - r.adsb_last_airborne >= GROUND_GAP_SECS)
  )
    ? fitReturnTails(db, airline, now)
    : new Set<string>();
  const isFit = (r: { tail_number: string }) => fitReturns.has(r.tail_number);
  const firstSweep = sighted.some((r) => r.adsb_last_airborne === null && isFit(r))
    ? (
        db.query("SELECT MIN(swept_at) AS at FROM adsb_sweeps WHERE airborne > 0").get() as {
          at: number | null;
        }
      ).at
    : null;
  const rows = sighted.map((r) =>
    r.adsb_last_airborne === null && isFit(r) ? { ...r, adsb_last_airborne: firstSweep } : r
  );

  // A tail the sheet labels is on the daily pace, so its turn is nearly always
  // inside the lead below: without its own, that pace would put off the look at
  // the very jets a return matters most for.
  const labelled = getSheetFitLabels(db, airline);
  const minLead = (tail: string) => (labelled.has(tail) ? SAME_LOOK_SECS : GAP_PULL_MIN_LEAD_SECS);
  const returned = rows
    .filter(
      (r) =>
        r.starlink_status === "negative" &&
        r.adsb_last_airborne !== null &&
        now - r.adsb_last_airborne >= GROUND_GAP_SECS &&
        r.next_check_after - now >= minLead(r.tail_number)
    )
    // Fit returns first, then longest silence when one sweep brings back more than the allowance.
    .sort(
      (a, b) =>
        Number(isFit(b)) - Number(isFit(a)) ||
        (a.adsb_last_airborne as number) - (b.adsb_last_airborne as number)
    );
  const pulled: string[] = [];
  db.transaction(() => {
    if (returned.length > 0) {
      const plan = negativeRecheckPlan(db, airline, now);
      let spent = (
        db
          .query("SELECT COUNT(*) AS n FROM united_fleet WHERE airline = ? AND gap_pulled_at > ?")
          .get(airline, now - DAY_SEC) as { n: number }
      ).n;
      const allowance = gapChecksPerDay(plan.negativeTails);
      const reserve = fitReturnReserve(allowance);
      const sweepsBetween = db.query(
        "SELECT COUNT(*) AS n FROM adsb_sweeps WHERE swept_at > ? AND swept_at < ? AND airborne > 0"
      );
      const pull = db.query(
        `UPDATE united_fleet
         SET next_check_after = ?, gap_pulled_at = ?,
             discovery_priority = MAX(discovery_priority, ?)
         WHERE tail_number = ? AND airline = ?`
      );
      for (const r of returned) {
        const fit = isFit(r);
        if (spent >= allowance - (fit ? 0 : reserve)) continue;
        if (!fit && !plan.retrofitting(r.tail_number, r.aircraft_type)) continue;
        const lastSeen = r.adsb_last_airborne as number;
        const sweeps = (sweepsBetween.get(lastSeen, now) as { n: number }).n;
        if (!sweepsCoverGap(sweeps, now - lastSeen, sweepIntervalSecs)) continue;
        pull.run(now, now, BUMPED_PRIORITY, r.tail_number, airline);
        pulled.push(r.tail_number);
        spent++;
      }
    }
    const stamp = db.query(
      "UPDATE united_fleet SET adsb_last_airborne = ? WHERE tail_number = ? AND airline = ?"
    );
    for (const r of rows) stamp.run(now, r.tail_number, airline);
  })();
  return pulled;
}

/**
 * 90 days, matching the sweep aggregates.
 *
 * These rows are the only unbiased flight-number-to-tail record the project
 * has: the ADS-B sweep covers the whole fleet, whereas starlink_verification_log
 * only holds tails the verifier chose to check (Starlink-suspected ones), which
 * is the selection bias the predictor's global priors exist to paper over. At
 * ~56k no_assignment observations a week there is far more signal here than in
 * the verification log, and at 7 days it was all being discarded before it
 * could be used. Raised now so the history accumulates.
 */
const ADSB_OBSERVATION_RETENTION_DAYS = 90;
const ADSB_SWEEP_RETENTION_DAYS = 90;

/** Persist one shadow sweep + its observations and prune old audit rows. */
export function recordAdsbSweep(
  db: Database,
  sweep: AdsbSweepRecord,
  observations: Array<Omit<AdsbObservationRecord, "id">>
): void {
  const obsCutoff = sweep.swept_at - ADSB_OBSERVATION_RETENTION_DAYS * DAY_SEC;
  const sweepCutoff = sweep.swept_at - ADSB_SWEEP_RETENTION_DAYS * DAY_SEC;
  db.transaction(() => {
    db.query(`
      INSERT INTO adsb_sweeps
        (swept_at, provider, requests, latency_ms, tails_queried, observed, airborne,
         matched, mismatched, no_assignment, no_callsign, non_revenue, low_speed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sweep.swept_at,
      sweep.provider,
      sweep.requests,
      sweep.latency_ms,
      sweep.tails_queried,
      sweep.observed,
      sweep.airborne,
      sweep.matched,
      sweep.mismatched,
      sweep.no_assignment,
      sweep.no_callsign,
      sweep.non_revenue,
      sweep.low_speed
    );
    for (const o of observations) {
      db.query(`
        INSERT INTO adsb_observations
          (observed_at, tail_number, callsign, hex, airborne, ground_speed, lat, lon,
           aircraft_type, provider, shadow_result, assigned_flight, ground_airport)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        o.observed_at,
        o.tail_number,
        o.callsign,
        o.hex,
        o.airborne,
        o.ground_speed,
        o.lat,
        o.lon,
        o.aircraft_type,
        o.provider,
        o.shadow_result,
        o.assigned_flight,
        o.ground_airport ?? null
      );
    }
    db.query("DELETE FROM adsb_observations WHERE observed_at < ?").run(obsCutoff);
    db.query("DELETE FROM adsb_sweeps WHERE swept_at < ?").run(sweepCutoff);
  })();
}

/** SQL twin of slotFlightKey (flight-number.ts); the prefixes are registry
 * literals, never caller input. */
function slotFlightSql(col: string, airlineCol: string): string {
  const rowIata = `CASE ${airlineCol} ${Object.entries(AIRLINES)
    .map(([code, cfg]) => `WHEN '${code}' THEN '${cfg.iata}'`)
    .join(" ")} END`;
  const cases = slotFlightPrefixes().map(({ prefix, marketing, fallback }) => {
    const rest = `substr(${col}, ${prefix.length + 1})`;
    const iata = marketing ? `'${marketing}'` : `COALESCE(${rowIata}, '${fallback}')`;
    // soldForOperator's rule.
    const sold = marketing
      ? ""
      : Object.entries(OWN_NUMBERS)
          .map(
            ([own, { expressFirst, last }]) => `
          AND (${iata} IS NOT '${own}' OR CAST(${rest} AS INTEGER) BETWEEN ${expressFirst} AND ${last})`
          )
          .join("");
    return `WHEN ${col} GLOB '${prefix}[0-9]*' AND ${rest} NOT GLOB '*[^0-9]*'${sold}
          THEN ${iata} || CAST(${rest} AS INTEGER)`;
  });
  return `CASE ${cases.join("\n        ")} ELSE ${col} END`;
}

/**
 * One row per physical departure: flight (slotFlightSql), departure airport and
 * departure time, keeping the most recently refreshed row. A tail swap leaves
 * the pre-swap row behind until that tail's next refresh, and one departure is
 * stored under several spellings; counting rows counted both. The newest row
 * is chosen BEFORE the equipped test, so a swap onto a non-Starlink tail
 * removes the departure instead of leaving the stale Starlink row standing.
 *
 * `equipped` is equippedSql, the predicate behind the headline counts and
 * the verdict engine's classifyRow; a tail missing from starlink_planes is not
 * equipped. Placeholders: the scope clause's, then [from, to) on departure_time.
 *
 * A tail the sheet lists on two tabs has two starlink_planes rows (N89349 in
 * Nov 2026); joining both would count each of its departures twice, so the
 * join takes one listing per tail, a verified one first.
 */
function departureSlotsSql(scopeClause: string): string {
  // departure_airport and departure_time are partition keys, so a caller's
  // WHERE on them is pushed below the window (route pages stay sub-ms).
  return `SELECT s.*, sp.Aircraft AS aircraft_type, sp.verified_wifi AS verified_wifi,
         CASE WHEN _sneg.tail_number IS NOT NULL THEN 1 ELSE 0 END AS settled_negative,
         _sneg.verified_wifi AS settled_wifi,
         CASE WHEN sp.TailNumber IS NOT NULL AND ${equippedSql("sp")} THEN 1 ELSE 0 END AS equipped
  FROM (
    SELECT k.*, ROW_NUMBER() OVER (
             PARTITION BY k.departure_time, k.departure_airport, k.slot_flight
             ORDER BY k.last_updated DESC, k.id DESC) AS slot_rank
    FROM (
      SELECT uf.*, ${slotFlightSql("uf.flight_number", "uf.airline")} AS slot_flight
      FROM upcoming_flights uf
      WHERE ${scopeClause} AND uf.departure_time >= ? AND uf.departure_time < ?
    ) k
  ) s
  LEFT JOIN starlink_planes sp ON sp.id = (
    SELECT _one.id FROM starlink_planes _one
    WHERE _one.TailNumber = s.tail_number AND _one.airline = s.airline
    ORDER BY (_one.verified_wifi = 'Starlink') DESC, _one.id ASC LIMIT 1
  )
  ${settledNegativeJoin("_sneg", "s.tail_number", "s.airline")}
  WHERE s.slot_rank = 1`;
}

/**
 * One tail leaves one airport at one time once. FR24 sometimes lists that
 * departure under two numbers (N741YX IAD-YYZ as RPA3453 and RPA741, the
 * second a registration echo); every count would then see two departures.
 * A tail's rows are replaced as one batch, so the batch is collapsed before it
 * is written: a regional operator's code on a regional-range number is the
 * real flight, otherwise the first listed wins.
 */
export function collapseTailDepartures<
  F extends { flight_number: string; departure_airport: string; departure_time: number },
>(airline: string, flights: readonly F[]): F[] {
  const cfg = AIRLINES[airline];
  const operatorCodes = slotFlightPrefixes().filter((p) => !p.marketing);
  const regionalPick = (f: F) => {
    const fn = f.flight_number;
    const operatorCoded = operatorCodes.some(
      (p) => fn.startsWith(p.prefix) && /^\d+$/.test(fn.slice(p.prefix.length))
    );
    const key = slotFlightKey(fn, airline);
    return cfg && operatorCoded && key && isRegionalNumber(cfg, key) ? 1 : 0;
  };
  const best = new Map<string, F>();
  for (const f of flights) {
    const k = `${f.departure_airport}|${f.departure_time}`;
    const prev = best.get(k);
    if (!prev || regionalPick(f) > regionalPick(prev)) best.set(k, f);
  }
  const keep = new Set(best.values());
  return flights.filter((f) => keep.has(f));
}

/**
 * A plane flies one leg at a time. Flightradar24 sometimes lists two days of
 * one plane at once (N142SY's list for 22 Dec 2026 held ICT-DEN-PSC-SFO and
 * SFO-PSP-SFO-BOI-DEN over the same hours), and nothing in the list says which
 * is the plane's: often both start where it last landed. So a leg whose hours
 * overlap another of the tail's legs is held back from the schedule, and its
 * flight is answered as one with no stored plane until a read lists one day.
 * A leg that has left is the plane's for certain: it stays, and only the
 * unflown legs it overlaps are held back. A leg with no arrival after its
 * departure has no hours to compare and stays.
 */
export function withoutOverlappingLegs<
  F extends { departure_time: number; arrival_time: number; departed_at?: number | null },
>(flights: readonly F[]): F[] {
  const timed = flights.filter((f) => f.arrival_time > f.departure_time);
  const left = (f: F) => (f.departed_at ?? 0) > 0;
  const held = new Set<F>();
  timed.forEach((a, i) => {
    for (const b of timed.slice(i + 1)) {
      if (a.departure_time >= b.arrival_time || b.departure_time >= a.arrival_time) continue;
      if (!left(a) || left(b)) held.add(a);
      if (!left(b) || left(a)) held.add(b);
    }
  });
  return flights.filter((f) => !held.has(f));
}

export type DepartureSlot = Flight & {
  id: number;
  /** The slot's flight key (UA1377 for UAL1377); a count key, not a display number. */
  slot_flight: string | null;
  aircraft_type: string | null;
  verified_wifi: string | null;
  settled_negative: number;
  settled_wifi: string | null;
  /** 1 when the slot's current tail passes equippedSql. */
  equipped: number;
};

/**
 * The airline clause for departure slots. With `partners`, a single-airline
 * scope also takes its operatingPartners' rows that carry its own marketed
 * numbers (AS832 on a Hawaiian A330 is an Alaska departure).
 */
export function slotScope(
  airline: AirlineFilter,
  partners: boolean
): { sql: string; params: string[] } {
  if (airline === undefined) return { sql: "1=1", params: [] };
  const codes = typeof airline === "string" ? [airline] : airline;
  const own = airlineIn(codes, "uf.airline");
  const cfg = codes.length === 1 ? AIRLINES[codes[0]] : undefined;
  const partnerCodes = partners ? (cfg?.operatingPartners ?? []) : [];
  if (!cfg || partnerCodes.length === 0) return own;
  const partner = airlineIn(partnerCodes, "uf.airline");
  const marketed = flightNumberGlob(
    [...new Set([cfg.iata, cfg.icao, ...cfg.carrierPrefixes])],
    "uf.flight_number"
  );
  return {
    sql: `(${own.sql} OR (${partner.sql} AND (${marketed.clause})))`,
    params: [...own.params, ...partner.params, ...marketed.params],
  };
}

export interface DepartureSlotQuery {
  from: number;
  to: number;
  /** Include operatingPartners' rows marketed under this airline (route surfaces). */
  partners?: boolean;
  /** Restrict to these stored spellings (all of one slot key, e.g. lookup variants). */
  flightNumbers?: readonly string[];
  /** Restrict to one airport pair (route pages). */
  origin?: string;
  destination?: string;
  /** Restrict to one aircraft (tail pages). */
  tail?: string;
}

/** departureSlotsSql bound to a scope, as a derived table plus its params. */
function departureSlots(
  airline: AirlineFilter,
  q: DepartureSlotQuery
): { sql: string; params: (string | number)[] } {
  const scope = slotScope(airline, q.partners ?? false);
  let clause = scope.sql;
  const params: (string | number)[] = [...scope.params];
  if (q.flightNumbers) {
    clause = `${clause} AND uf.flight_number IN (${placeholders(q.flightNumbers) || "NULL"})`;
    params.push(...q.flightNumbers);
  }
  if (q.origin) {
    clause = `${clause} AND uf.departure_airport = ?`;
    params.push(q.origin);
  }
  if (q.destination) {
    clause = `${clause} AND uf.arrival_airport = ?`;
    params.push(q.destination);
  }
  if (q.tail) {
    clause = `${clause} AND uf.tail_number = ?`;
    params.push(q.tail);
  }
  return { sql: `(${departureSlotsSql(clause)})`, params: [...params, q.from, q.to] };
}

/** Physical departures in [from, to), newest row per slot, departure_time ascending. */
export function getDepartureSlots(
  db: Database,
  airline: AirlineFilter,
  q: DepartureSlotQuery
): DepartureSlot[] {
  const slots = departureSlots(airline, q);
  return db
    .query(`SELECT * FROM ${slots.sql} d ORDER BY d.departure_time ASC, d.id ASC`)
    .all(...slots.params) as DepartureSlot[];
}

export interface RouteDepartureRow {
  /** The marketed number, a valid /check-flight permalink on the tenant's site. */
  flight_number: string;
  departure_time: number;
  tail_number: string;
  aircraft_type: string | null;
  verified: boolean;
}

/**
 * Equipped departures on one pair in the next 48h under the numbers the
 * airline sells them as. Slots already carry the marketed key (OO3448 on an
 * Alaska row is AS3448); a slot whose key is no permalink of the airline (an
 * ATC callsign such as SKW312R) is a positioning leg nobody books and would
 * be a dead link, so it is left off.
 */
export function getRouteDepartures(
  db: Database,
  airline: string,
  origin: string,
  destination: string,
  nowSec = unixNow()
): RouteDepartureRow[] {
  const cfg = AIRLINES[airline];
  if (!cfg) return [];
  const permalink = canonicalPermalinkFor(cfg);
  return getDepartureSlots(db, airline, {
    from: nowSec,
    to: nowSec + DEPARTURE_WINDOW_SEC,
    partners: true,
    origin,
    destination,
  }).flatMap((r) =>
    r.equipped === 1 && r.slot_flight && permalink.test(r.slot_flight)
      ? [
          {
            flight_number: r.slot_flight,
            departure_time: r.departure_time,
            tail_number: r.tail_number,
            aircraft_type: r.aircraft_type ?? null,
            verified: rowEvidence(r) === "verified",
          },
        ]
      : []
  );
}

// One definition of "departure on a Starlink-equipped aircraft, next 48h".
// The homepage airports panel, /routes and the route pages all count from
// departureSlots, so they can never disagree under the same window label.
function equippedWindow(airline: AirlineFilter, nowSec: number) {
  return departureSlots(airline, {
    from: nowSec,
    to: nowSec + DEPARTURE_WINDOW_SEC,
    partners: true,
  });
}

export function getAirportDepartures(
  db: Database,
  airline?: AirlineFilter,
  nowSec = unixNow()
): AirportDepartures {
  const slots = equippedWindow(airline, nowSec);
  const rows = db
    .query(
      `SELECT d.departure_airport AS airport, COUNT(*) AS count FROM ${slots.sql} d
       WHERE d.equipped = 1 GROUP BY d.departure_airport ORDER BY count DESC LIMIT 30`
    )
    .all(...slots.params) as Array<{ airport: string; count: number }>;

  return { rows, windowLabel: `next ${DEPARTURE_WINDOW_HOURS} hours` };
}

/**
 * Equipped route pairs in /routes order, plus the uncapped departure total
 * from the same pass (a window over the grouped rows runs before LIMIT), so
 * the slot table is built once and the header never disagrees with what a
 * user could count by paging the rows.
 */
function rankedEquippedRoutes(
  db: Database,
  airline: AirlineFilter,
  nowSec: number,
  limit: number,
  offset: number
): { rows: RouteScheduleRow[]; total: number } {
  const slots = equippedWindow(airline, nowSec);
  const ranked = db
    .query(
      `SELECT d.departure_airport AS origin, d.arrival_airport AS destination,
              COUNT(*) AS departures, COUNT(DISTINCT d.slot_flight) AS flight_numbers,
              MIN(d.departure_time) AS next_departure,
              SUM(COUNT(*)) OVER () AS total
       FROM ${slots.sql} d WHERE d.equipped = 1
       GROUP BY d.departure_airport, d.arrival_airport
       ORDER BY departures DESC, flight_numbers DESC, origin ASC LIMIT ? OFFSET ?`
    )
    .all(...slots.params, limit, offset) as Array<RouteScheduleRow & { total: number }>;
  return {
    rows: ranked.map(({ total: _, ...r }) => r),
    total: ranked[0]?.total ?? 0,
  };
}

export function getRouteStarlinkSchedule(
  db: Database,
  airline?: AirlineFilter,
  nowSec = unixNow()
): RouteSchedule {
  const { rows, total } = rankedEquippedRoutes(db, airline, nowSec, 60, 0);
  return { rows, totalDepartures: total, windowLabel: `next ${DEPARTURE_WINDOW_HOURS} hours` };
}

/** Every equipped route pair in the live window, uncapped: the /routes map
 * draws the whole network, where the table only ranks the busiest. */
export function getRouteNetworkRows(
  db: Database,
  airline?: AirlineFilter,
  nowSec = unixNow()
): RouteSchedule {
  const { rows, total } = rankedEquippedRoutes(db, airline, nowSec, -1, 0);
  return { rows, totalDepartures: total, windowLabel: `next ${DEPARTURE_WINDOW_HOURS} hours` };
}

// Ten charted weeks plus the partial current one.
const INSTALL_PACE_LOOKBACK_DAYS = 77;

function computeInstallPace(
  db: Database,
  airline: AirlineFilter | undefined,
  fleetStats: FleetStats
): InstallPace {
  // Same filters as getRecentInstalls — INSTALL_FILTER excludes every bulk
  // writer (seed, type_deterministic, flyertalk) whose shared DateFound would
  // render as a one-week "install spike".
  const q = withAirline(
    `SELECT DateFound AS d, fleet FROM starlink_planes
     WHERE DateFound >= ?
       AND ${equippedSql("starlink_planes")}
       AND ${INSTALL_FILTER}`,
    airline,
    "",
    [isoDateDaysAgo(INSTALL_PACE_LOOKBACK_DAYS)]
  );
  const found = db.query(q.sql).all(...q.params) as Array<{ d: string; fleet: string | null }>;

  // Bucket by week starting Monday, then fill the trailing 10 weeks so
  // zero-install weeks are visible instead of silently skipped.
  const weekStartOf = (date: Date): string => {
    const day = (date.getUTCDay() + 6) % 7;
    const monday = new Date(date.getTime() - day * 86400_000);
    return monday.toISOString().slice(0, 10);
  };
  const byWeek = new Map<string, number>();
  const mainlineByWeek = new Map<string, number>();
  for (const r of found) {
    const dt = new Date(`${r.d}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) continue;
    const wk = weekStartOf(dt);
    byWeek.set(wk, (byWeek.get(wk) || 0) + 1);
    if (normalizeFleet(r.fleet) === "mainline")
      mainlineByWeek.set(wk, (mainlineByWeek.get(wk) || 0) + 1);
  }

  const currentWeek = weekStartOf(new Date());
  const weeks: InstallPaceWeek[] = [];
  for (let i = 9; i >= 0; i--) {
    const wk = weekStartOf(new Date(Date.now() - i * 7 * 86400_000));
    weeks.push({ weekStart: wk, installs: byWeek.get(wk) || 0 });
  }

  // Pace: average of the 6 most recent *complete* weeks of mainline installs.
  const fullWeeks = weeks.filter((w) => w.weekStart !== currentWeek).slice(-6);
  const rawPace =
    fullWeeks.length > 0
      ? fullWeeks.reduce((s, w) => s + (mainlineByWeek.get(w.weekStart) || 0), 0) / fullWeeks.length
      : 0;
  // Round before projecting so a reader recomputing from the displayed pace
  // lands on the same answer.
  const mainlinePaceWk = Math.round(rawPace * 10) / 10;

  // express/mainline mirror getFleetStats — the same numbers the homepage rings
  // show, so the two pages can never disagree.
  const express = { starlink: fleetStats.express.starlink, total: fleetStats.express.total };
  const mainline = { starlink: fleetStats.mainline.starlink, total: fleetStats.mainline.total };

  const remainingMainline = Math.max(0, mainline.total - mainline.starlink);
  let projectedFinishMonth: string | null = null;
  if (mainlinePaceWk >= 0.5 && remainingMainline > 0) {
    const weeksLeft = remainingMainline / mainlinePaceWk;
    // Beyond ~3 years a straight-line extrapolation is noise, not a projection.
    if (weeksLeft <= 156) {
      const finish = new Date(Date.now() + weeksLeft * 7 * 86400_000);
      const m = finish.getUTCMonth();
      const season = m <= 3 ? "early" : m <= 7 ? "mid" : "late";
      projectedFinishMonth = `${season} ${finish.getUTCFullYear()}`;
    }
  }

  return {
    weeks,
    express,
    mainline,
    mainlinePaceWk,
    remainingMainline,
    projectedFinishMonth,
  };
}

function emptyProviders(): Record<WifiProvider, number> {
  return {
    starlink: 0,
    starlink_listed: 0,
    viasat: 0,
    panasonic: 0,
    thales: 0,
    none: 0,
    unknown: 0,
  };
}

/**
 * A square in the "unknown" bucket says "Not checked yet" from the settled
 * reading alone, which one check doesn't make. Where our checks have read the
 * plane, the tail carries what they read, for its label only: the bucket, and
 * so every count the squares add up to, stays where it is.
 */
function noteUnsettledReads(db: Database, tails: FleetTail[], sole: string | null): void {
  const byAirline = new Map<string, FleetTail[]>();
  for (const t of tails) {
    const airline = t.airline ?? sole;
    // A reading that shows no Wi-Fi is no check to quote on the square.
    if (t.provider !== "unknown" || !airline || aircraftOnlySite(AIRLINES[airline])) continue;
    byAirline.set(airline, [...(byAirline.get(airline) ?? []), t]);
  }
  for (const [airline, group] of byAirline) {
    const byTail = new Map(group.map((t) => [t.tail, t]));
    // One MAX() in the select, so SQLite reads wifi_provider off the newest row.
    const rows = db
      .query(
        `SELECT tail_number, COUNT(*) AS checks, SUM(has_starlink) AS starlink,
                MAX(checked_at) AS at, wifi_provider
         FROM starlink_verification_log
         WHERE airline = ? AND tail_number IN (${group.map(() => "?").join(", ")})
           AND ${TAIL_CHECK_WHERE}
         GROUP BY tail_number`
      )
      .all(airline, ...byTail.keys()) as Array<{
      tail_number: string;
      checks: number;
      starlink: number;
      wifi_provider: string;
    }>;
    for (const r of rows) {
      const t = byTail.get(r.tail_number);
      if (t) t.read = { wifi: r.wifi_provider, checks: r.checks, starlink: r.starlink > 0 };
    }
  }
}

// withPartners: a single-airline /fleet that also counts its programme
// partners' tails (tenantProgrammeRoster), so its header matches the homepage.
function computeFleetPageData(
  db: Database,
  airline: AirlineFilter | undefined,
  withPartners: boolean
): FleetPageData {
  const sole = typeof airline === "string" ? airline : airline?.length === 1 ? airline[0] : null;
  const rows =
    withPartners && sole ? tenantProgrammeRoster(db, sole) : programmeRoster(db, airline);

  const allTails: FleetTail[] = [];
  const familyMap = new Map<string, FleetFamily>();
  const carrierMap = new Map<string, { confirmed: number; total: number }>();
  const bodyClass = {
    regional: emptyProviders(),
    narrowbody: emptyProviders(),
    widebody: emptyProviders(),
  } as Record<BodyClass, Record<WifiProvider, number>>;

  let totalStarlink = 0;
  const airlineMap = new Map<string, { code: string; starlink: number; total: number }>();

  for (const r of rows) {
    const family = r.family === "other" ? "unknown" : r.family;
    const { equipped } = r;
    const own = airlineMap.get(r.airline) ?? { code: r.airline, starlink: 0, total: 0 };
    own.total++;
    if (equipped) own.starlink++;
    airlineMap.set(r.airline, own);
    // The observed provider. A Starlink observation on a tail the one
    // definition doesn't count (a settle or listing says otherwise) is a
    // conflict, shown as unchecked rather than as a second Starlink count.
    const rawProvider = normalizeWifiProvider(r.verified_wifi);
    // On a page over several airlines, an airline known by aircraft type keeps
    // out of the squares counted one by one, whatever a single row carries.
    // The same on an airline's own page for a programme partner's aircraft.
    const byTypeAmongOthers =
      r.airline !== sole && AIRLINES[r.airline] && trackingMethod(AIRLINES[r.airline]) === "type";
    const provider: WifiProvider = equipped
      ? // Every equipped tail lands in a Starlink bucket, so the squares always
        // add up to the count the header, the type bars and MCP report. Without
        // an observation of its own it is "reported, not confirmed".
        equippedTier({ listedVerified: r.listedVerified, fleetWifi: r.verified_wifi }) ===
          "verified" && !byTypeAmongOthers
        ? "starlink"
        : "starlink_listed"
      : rawProvider === "other" || rawProvider === "starlink"
        ? "unknown"
        : (rawProvider as WifiProvider);
    const body = bodyClassOf(family);

    const tail: FleetTail = {
      tail: r.tail_number,
      type: r.aircraft_type || "",
      family,
      provider,
      fleet: normalizeFleet(r.fleet) as FleetTail["fleet"],
      verified_at: r.verified_at,
      airline: r.airline,
    };
    allTails.push(tail);

    if (equipped) totalStarlink++;
    bodyClass[body][provider]++;

    let fam = familyMap.get(family);
    if (!fam) {
      fam = { family, body, total: 0, starlink: 0, tails: [] };
      familyMap.set(family, fam);
    }
    fam.total++;
    fam.tails.push(tail);
    if (equipped) fam.starlink++;

    // Express tails whose operator field names no regional (United's own name,
    // or blank: 157 of 507 UA express tails) still count, under one row, so
    // the panel's totals add up to the express fleet.
    const carrier = normalizeCarrier(r.operated_by) ?? UNATTRIBUTED_CARRIER;
    if (r.fleet === "express") {
      const c = carrierMap.get(carrier) || { confirmed: 0, total: 0 };
      c.total++;
      if (equipped) c.confirmed++;
      carrierMap.set(carrier, c);
    }
  }

  // Excluded types stay visible (labelled) but never enter totals, pulse,
  // carriers, or the tail registry.
  if (sole) {
    const excludedFamilies = AIRLINES[sole]?.programExclusions?.families ?? [];
    const inProgramme = new Set(rows.map((r) => r.tail_number));
    const exclusionLabel = programmeExclusionLabel(sole);
    for (const r of fleetRoster(db, sole)) {
      // Freighters are also outside the programme; they stay off this page.
      if (inProgramme.has(r.tail_number) || !excludedFamilies.includes(r.family)) continue;
      const family = r.family === "other" ? "unknown" : r.family;
      const rawProvider = normalizeWifiProvider(r.verified_wifi);
      const provider: WifiProvider =
        rawProvider === "other" || rawProvider === "starlink"
          ? "unknown"
          : (rawProvider as WifiProvider);
      const tail: FleetTail = {
        tail: r.tail_number,
        type: r.aircraft_type || "",
        family,
        provider,
        fleet: normalizeFleet(r.fleet) as FleetTail["fleet"],
        verified_at: r.verified_at,
      };
      let fam = familyMap.get(family);
      if (!fam) {
        fam = {
          family,
          body: bodyClassOf(family),
          total: 0,
          starlink: 0,
          tails: [],
          outsideProgramme: { label: exclusionLabel },
        };
        familyMap.set(family, fam);
      }
      fam.total++;
      fam.tails.push(tail);
    }
  }

  noteUnsettledReads(
    db,
    [...familyMap.values()].flatMap((f) => f.tails),
    sole
  );

  const families = [...familyMap.values()].sort((a, b) => {
    if (a.family === "unknown") return 1;
    if (b.family === "unknown") return -1;
    return (
      Number(!!a.outsideProgramme) - Number(!!b.outsideProgramme) ||
      b.starlink / b.total - a.starlink / a.total ||
      b.total - a.total
    );
  });

  const carriers: FleetCarrier[] = [...carrierMap.entries()]
    .map(([name, c]) => ({
      name,
      confirmed: c.confirmed,
      total: c.total,
      pct: c.total > 0 ? (c.confirmed / c.total) * 100 : 0,
      ...(name === UNATTRIBUTED_CARRIER ? { unattributed: true } : {}),
    }))
    .sort((a, b) => Number(!!a.unattributed) - Number(!!b.unattributed) || b.pct - a.pct);

  const equippedTails = new Set(rows.filter((r) => r.equipped).map((r) => r.tail_number));

  const pulse = computePulse(db, airline);
  // Install pace is a single-airline narrative (its projection extrapolates one
  // airline's retrofit program); the hub's mixed fleet gets no pace section.
  // Tenant readers pass a one-element array, direct callers pass a string code.
  const soleAirline =
    typeof airline === "string" ? airline : airline?.length === 1 ? airline[0] : null;
  const stays = soleAirline ? shopStays(db, soleAirline) : null;
  const installPace = soleAirline
    ? computeInstallPace(db, airline, getFleetStats(db, soleAirline))
    : null;

  return {
    pulse,
    families,
    carriers,
    bodyClass,
    allTails,
    totalFleet: allTails.length,
    totalStarlink,
    byAirline: [...airlineMap.values()],
    installPace,
    // Single-airline narrative like installPace — the hub page must not show
    // one airline's pipeline as if it covered every tracked fleet.
    progress: soleAirline ? getFleetProgress(db, airline) : [],
    anchors: soleAirline ? getFleetAnchors(db, airline) : [],
    // The community sheet lags united.com, so it still carries tails we have
    // already settled as equipped. Showing one as "in mod" or "awaiting
    // verification" contradicts the same page's own equipped count, so the
    // pipeline only speaks for tails that are not equipped yet, nor for one
    // our flight data has seen leave the shop since.
    progressTails: stays
      ? getFleetProgressTails(db, airline).filter((r) => !equippedTails.has(r.tail) && stays.row(r))
      : [],
    movements: soleAirline ? computeFleetMovements(db, airline) : [],
    sheetReported: soleAirline ? getListedNotCounted(db, soleAirline) : [],
    sheetFitting:
      soleAirline && stays
        ? getSheetModNotes(db, soleAirline).filter(
            (n) => !equippedTails.has(n.tail) && stays.note(n)
          )
        : [],
    shopExits: soleAirline ? getRecentShopExits(db, soleAirline) : [],
    likelyExits: soleAirline ? getLikelyShopExits(db, soleAirline) : [],
  };
}

/** How far past asOf the pulse keeps legs that haven't left yet: a page
 * cached that long still brings each departure into view on time. */
export const PULSE_LEAD_SEC = 3600;
/** No stored leg runs longer than this; a longer one is a bad row. */
const MAX_LEG_SEC = 20 * 3600;

interface PulseRow {
  d: number;
  a: number;
  tail: string;
  airline: string;
  fn: string;
  origin: string;
  destination: string;
  aircraft: string | null;
}

/**
 * Each tail's legs as one plane can fly them: where a stored leg's arrival
 * runs past the same tail's next departure (a stale row, an early swap), the
 * earlier leg is cut back to that departure. Departure order.
 */
function oneLegAtATime(rows: PulseRow[]): PulseRow[] {
  const byTail = new Map<string, PulseRow[]>();
  for (const r of rows) {
    const key = `${r.airline}|${r.tail}`;
    const list = byTail.get(key) ?? [];
    list.push({ ...r });
    byTail.set(key, list);
  }
  const out: PulseRow[] = [];
  for (const list of byTail.values()) {
    list.sort((x, y) => x.d - y.d);
    for (let i = 0; i < list.length - 1; i++) {
      if (list[i].a > list[i + 1].d) list[i].a = list[i + 1].d;
    }
    out.push(...list.filter((r) => r.a > r.d));
  }
  return out.sort((x, y) => x.d - y.d || x.fn.localeCompare(y.fn));
}

/** How far ahead /fleet's in-air line runs at most. */
export const PULSE_SPAN_SEC = 72 * 3600;
/** The line's sample spacing. */
export const PULSE_STEP_SEC = 1800;

export function computePulse(
  db: Database,
  airline?: AirlineFilter,
  nowSec = unixNow()
): FleetPageData["pulse"] {
  // Rows reach six hours back, so a schedule that ended this evening still
  // reads as data ("none in the air"), not as no data. The line and its peak
  // start at now and run three days on: the caption's own words.
  const winStart = nowSec - 6 * 3600;
  const winCap = nowSec + PULSE_SPAN_SEC;

  // A flight airborne at winStart departed before it; no leg is longer than a day.
  const slots = departureSlots(airline, { from: winStart - DAY_SEC, to: winCap + 1 });
  const rows = db
    .query(
      `SELECT d.departure_time AS d, d.arrival_time AS a, d.tail_number AS tail,
              d.airline AS airline, COALESCE(d.slot_flight, d.flight_number) AS fn,
              d.departure_airport AS origin, d.arrival_airport AS destination,
              d.aircraft_type AS aircraft
       FROM ${slots.sql} d
       WHERE d.equipped = 1 AND d.arrival_time >= ?`
    )
    .all(...slots.params, winStart) as PulseRow[];

  const legs = oneLegAtATime(rows.filter((f) => f.a > f.d && f.a - f.d <= MAX_LEG_SEC))
    .filter((f) => f.d <= nowSec + PULSE_LEAD_SEC && f.a > nowSec)
    .map((f) => {
      const cfg = AIRLINES[f.airline];
      const flightNumber = cfg ? marketingFlightNumber(cfg, f.fn) : f.fn;
      return {
        tail: f.tail,
        airline: f.airline,
        flightNumber,
        linkable: cfg ? canonicalPermalinkFor(cfg).test(flightNumber) : false,
        origin: f.origin,
        destination: f.destination,
        departure: f.d,
        arrival: f.a,
        aircraftType: f.aircraft,
      };
    });
  const airborneNow = legs.filter((l) => isAirborneAt(l, nowSec)).length;

  if (rows.length === 0) {
    return {
      now: 0,
      sparkline: [],
      through: nowSec,
      peak: 0,
      totalHours: 0,
      asOf: nowSec,
      until: nowSec + PULSE_LEAD_SEC,
      legs: [],
    };
  }

  const events: Array<[number, number]> = [];
  let totalSec = 0;
  // The last second any stored leg is off the ground: the line ends there, not
  // at a promised three days.
  let lastAloft = 0;
  for (const f of rows) {
    const { liftoff, landing } = airborneWindow(f.d, f.a);
    events.push([liftoff, 1], [landing, -1]);
    totalSec += f.a - f.d;
    if (landing - 1 > lastAloft) lastAloft = landing - 1;
  }
  events.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const winEnd = Math.min(lastAloft, winCap);
  const step = PULSE_STEP_SEC;
  const sparkline: number[] = [];
  let airborne = 0;
  let ei = 0;
  let peak = 0;

  for (let t = nowSec; t <= Math.max(winEnd, nowSec); t += step) {
    while (ei < events.length && events[ei][0] <= t) {
      airborne += events[ei][1];
      ei++;
    }
    sparkline.push(airborne);
    if (airborne > peak) peak = airborne;
  }

  return {
    now: airborneNow,
    sparkline,
    through: nowSec + Math.max(0, sparkline.length - 1) * step,
    // The buckets sample every half hour; the exact count can sit above them.
    peak: Math.max(peak, airborneNow),
    totalHours: totalSec / 3600,
    asOf: nowSec,
    until: nowSec + PULSE_LEAD_SEC,
    legs,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Qatar schedule cache — equipment-per-flight from QR's flight-status API.
// ─────────────────────────────────────────────────────────────────────────────

export interface QatarScheduleRow {
  flight_number: string;
  scheduled_date: string;
  departure_airport: string | null;
  arrival_airport: string | null;
  departure_time: number | null;
  arrival_time: number | null;
  equipment_code: string | null;
  wifi_verdict: string | null;
  flight_status: string | null;
  last_updated: number;
}

export function upsertQatarSchedule(db: Database, row: QatarScheduleRow): void {
  db.query(
    `INSERT INTO qatar_schedule
       (flight_number, scheduled_date, departure_airport, arrival_airport,
        departure_time, arrival_time, equipment_code, wifi_verdict,
        flight_status, last_updated)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(flight_number, scheduled_date) DO UPDATE SET
       departure_airport = excluded.departure_airport,
       arrival_airport   = excluded.arrival_airport,
       departure_time    = excluded.departure_time,
       arrival_time      = excluded.arrival_time,
       equipment_code    = excluded.equipment_code,
       wifi_verdict      = excluded.wifi_verdict,
       flight_status     = excluded.flight_status,
       last_updated      = excluded.last_updated`
  ).run(
    row.flight_number,
    row.scheduled_date,
    row.departure_airport,
    row.arrival_airport,
    row.departure_time,
    row.arrival_time,
    row.equipment_code,
    row.wifi_verdict,
    row.flight_status,
    row.last_updated
  );
}

/**
 * Look up QR flights for a date range. Matches by flight_number (variants
 * passed in pre-normalized, e.g. ["QR1", "QR001"]) AND by departure_time
 * window — same shape /api/check-flight uses for other carriers.
 */
export function getQatarScheduleByFlight(
  db: Database,
  flightNumberVariants: string[],
  startOfDay: number,
  endOfDay: number
): QatarScheduleRow[] {
  if (flightNumberVariants.length === 0) return [];
  const ph = placeholders(flightNumberVariants);
  return db
    .query(
      `SELECT * FROM qatar_schedule
       WHERE flight_number IN (${ph})
         AND departure_time >= ?
         AND departure_time < ?
       ORDER BY departure_time ASC`
    )
    .all(...flightNumberVariants, startOfDay, endOfDay) as QatarScheduleRow[];
}

export function getQatarScheduleByRoute(
  db: Database,
  origin: string,
  destination: string,
  startOfDay: number,
  endOfDay: number
): QatarScheduleRow[] {
  return db
    .query(
      `SELECT * FROM qatar_schedule
       WHERE departure_airport = ?
         AND arrival_airport = ?
         AND departure_time >= ?
         AND departure_time < ?
       ORDER BY departure_time ASC`
    )
    .all(
      origin.toUpperCase(),
      destination.toUpperCase(),
      startOfDay,
      endOfDay
    ) as QatarScheduleRow[];
}

/**
 * Drop departed rows, but only for the given routes — a route whose fetch
 * failed this run keeps its stale rows (bounded growth, heals on recovery,
 * and the freshness gauge stays honest because old timestamps survive).
 */
export function pruneQatarScheduleBefore(
  db: Database,
  beforeEpoch: number,
  routes: ReadonlyArray<readonly [string, string]>
): number {
  const stmt = db.query(
    "DELETE FROM qatar_schedule WHERE departure_time < ? AND departure_airport = ? AND arrival_airport = ?"
  );
  let pruned = 0;
  for (const [origin, destination] of routes) {
    pruned += stmt.run(beforeEpoch, origin, destination).changes;
  }
  return pruned;
}

export function getQatarScheduleStats(db: Database): {
  total: number;
  starlink: number;
  rolling: number;
  none: number;
  lastUpdated: number | null;
} {
  const counts = db
    .query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN wifi_verdict = 'Starlink' THEN 1 ELSE 0 END) AS starlink,
         SUM(CASE WHEN wifi_verdict = 'Rolling'  THEN 1 ELSE 0 END) AS rolling,
         SUM(CASE WHEN wifi_verdict = 'None'     THEN 1 ELSE 0 END) AS none,
         MAX(last_updated) AS lastUpdated
       FROM qatar_schedule`
    )
    .get() as {
    total: number;
    starlink: number;
    rolling: number;
    none: number;
    lastUpdated: number | null;
  };
  return {
    total: counts.total ?? 0,
    starlink: counts.starlink ?? 0,
    rolling: counts.rolling ?? 0,
    none: counts.none ?? 0,
    lastUpdated: counts.lastUpdated ?? null,
  };
}

/**
 * Backstop for rows the route-scoped prune can never match: a by-route
 * response also carries through-legs off the queried pair (DOH-AKL returns
 * ADL-AKL), and those survived for months.
 */
export function pruneQatarScheduleGlobalBefore(db: Database, beforeEpoch: number): number {
  return db.query("DELETE FROM qatar_schedule WHERE departure_time < ?").run(beforeEpoch).changes;
}

/** Forward-schedule counts by stored verdict — the meta counters' source. */
export function countQatarForwardSchedule(
  db: Database,
  afterEpoch: number
): { total: number; Starlink: number; Rolling: number; None: number } {
  const rows = db
    .query(
      "SELECT wifi_verdict AS v, COUNT(*) AS n FROM qatar_schedule WHERE departure_time > ? GROUP BY wifi_verdict"
    )
    .all(afterEpoch) as Array<{ v: string | null; n: number }>;
  const out = { total: 0, Starlink: 0, Rolling: 0, None: 0 };
  for (const r of rows) {
    out.total += r.n;
    if (r.v === "Starlink" || r.v === "Rolling" || r.v === "None") out[r.v] += r.n;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Qatar equipment history + fetch coverage (hub lookups beyond the window).
// ─────────────────────────────────────────────────────────────────────────────

export interface QatarHistoryRow {
  flight_number: string;
  departure_airport: string;
  service_date: string;
  arrival_airport: string | null;
  departure_time: number;
  arrival_time: number | null;
  equipment_code: string | null;
  first_equipment_code: string | null;
  first_seen_at: number;
  first_seen_lead_sec: number;
  last_seen_at: number;
  flight_status: string | null;
  fetch_origin: string;
  fetch_destination: string;
  fetch_date: string;
  stale_at: number | null;
}

export type QatarHistoryUpsert = Pick<
  QatarHistoryRow,
  | "flight_number"
  | "departure_airport"
  | "service_date"
  | "arrival_airport"
  | "departure_time"
  | "arrival_time"
  | "equipment_code"
  | "flight_status"
  | "fetch_origin"
  | "fetch_destination"
  | "fetch_date"
>;

// The readonly test snapshot and older prod copies predate these tables; a
// reader must answer "nothing" rather than throw. Only presence is cached —
// a table created later on the same handle is picked up.
const knownTables = new WeakMap<Database, Set<string>>();
function hasTable(db: Database, table: string): boolean {
  let known = knownTables.get(db);
  if (known?.has(table)) return true;
  if (!tableExists(db, table)) return false;
  if (!known) {
    known = new Set();
    knownTables.set(db, known);
  }
  known.add(table);
  return true;
}

export function upsertQatarEquipmentHistory(
  db: Database,
  row: QatarHistoryUpsert,
  nowSec: number
): void {
  db.query(
    `INSERT INTO qatar_equipment_history
       (flight_number, departure_airport, service_date, arrival_airport, departure_time,
        arrival_time, equipment_code, first_equipment_code, first_seen_at, first_seen_lead_sec,
        last_seen_at, flight_status, fetch_origin, fetch_destination, fetch_date, stale_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)
     ON CONFLICT(flight_number, departure_airport, service_date) DO UPDATE SET
       arrival_airport   = excluded.arrival_airport,
       departure_time    = excluded.departure_time,
       arrival_time      = excluded.arrival_time,
       equipment_code    = excluded.equipment_code,
       flight_status     = excluded.flight_status,
       last_seen_at      = excluded.last_seen_at,
       fetch_origin      = excluded.fetch_origin,
       fetch_destination = excluded.fetch_destination,
       fetch_date        = excluded.fetch_date,
       stale_at          = NULL`
  ).run(
    row.flight_number,
    row.departure_airport,
    row.service_date,
    row.arrival_airport,
    row.departure_time,
    row.arrival_time,
    row.equipment_code,
    row.equipment_code,
    nowSec,
    row.departure_time - nowSec,
    nowSec,
    row.flight_status,
    row.fetch_origin,
    row.fetch_destination,
    row.fetch_date
  );
}

/**
 * A successful re-fetch that no longer returns a row it used to is Qatar
 * dropping that flight: mark it stale. Only future departures — Qatar may stop
 * listing a flight once it has operated, which is not a retraction.
 */
export function markQatarHistoryStale(
  db: Database,
  origin: string,
  destination: string,
  fetchDate: string,
  fetchStartSec: number,
  nowSec: number = fetchStartSec
): number {
  return db
    .query(
      `UPDATE qatar_equipment_history SET stale_at = ?
       WHERE fetch_origin = ? AND fetch_destination = ? AND fetch_date = ?
         AND last_seen_at < ? AND departure_time >= ? AND stale_at IS NULL`
    )
    .run(nowSec, origin, destination, fetchDate, fetchStartSec, fetchStartSec).changes;
}

export function recordQatarFetchCoverage(
  db: Database,
  origin: string,
  destination: string,
  fetchDate: string,
  nowSec: number
): void {
  db.query(
    `INSERT INTO qatar_fetch_coverage (origin, destination, fetch_date, fetched_at)
     VALUES (?,?,?,?)
     ON CONFLICT(origin, destination, fetch_date) DO UPDATE SET fetched_at = excluded.fetched_at`
  ).run(origin, destination, fetchDate, nowSec);
}

function variantPlaceholders(variants: readonly string[]): string {
  return placeholders(variants);
}

/** Non-stale legs by service date, departure_time ascending. */
export function getQatarEquipmentHistory(
  db: Database,
  variants: readonly string[],
  sinceDate: string,
  untilDate: string
): QatarHistoryRow[] {
  if (variants.length === 0 || !hasTable(db, "qatar_equipment_history")) return [];
  return db
    .query(
      `SELECT * FROM qatar_equipment_history
       WHERE flight_number IN (${variantPlaceholders(variants)})
         AND service_date >= ? AND service_date <= ?
         AND stale_at IS NULL
       ORDER BY departure_time ASC`
    )
    .all(...variants, sinceDate, untilDate) as QatarHistoryRow[];
}

/** Legs departing in a UTC window, stale ones INCLUDED: the caller needs them
 * to suppress the matching (unretirable) qatar_schedule row. */
export function getQatarEquipmentHistoryByWindow(
  db: Database,
  variants: readonly string[],
  startSec: number,
  endSec: number
): QatarHistoryRow[] {
  if (variants.length === 0 || !hasTable(db, "qatar_equipment_history")) return [];
  return db
    .query(
      `SELECT * FROM qatar_equipment_history
       WHERE flight_number IN (${variantPlaceholders(variants)})
         AND departure_time >= ? AND departure_time < ?
       ORDER BY departure_time ASC`
    )
    .all(...variants, startSec, endSec) as QatarHistoryRow[];
}

/** The by-route queries that have returned this flight number since a date. */
export function getQatarHistoryRoutes(
  db: Database,
  variants: readonly string[],
  sinceDate: string
): Array<{ origin: string; destination: string }> {
  if (variants.length === 0 || !hasTable(db, "qatar_equipment_history")) return [];
  return db
    .query(
      `SELECT DISTINCT fetch_origin AS origin, fetch_destination AS destination
       FROM qatar_equipment_history
       WHERE flight_number IN (${variantPlaceholders(variants)}) AND service_date >= ?`
    )
    .all(...variants, sinceDate) as Array<{ origin: string; destination: string }>;
}

/** "ORIGIN-DEST-DATE" → latest fetched_at, for the successful fetches among
 * the given ones. */
export function getQatarFetchCoverage(
  db: Database,
  pairs: ReadonlyArray<{ origin: string; destination: string }>,
  fetchDates: readonly string[]
): Map<string, number> {
  const out = new Map<string, number>();
  if (pairs.length === 0 || fetchDates.length === 0 || !hasTable(db, "qatar_fetch_coverage")) {
    return out;
  }
  const rows = db
    .query(
      `SELECT origin, destination, fetch_date, fetched_at FROM qatar_fetch_coverage
       WHERE fetch_date IN (${variantPlaceholders(fetchDates)})`
    )
    .all(...fetchDates) as Array<{
    origin: string;
    destination: string;
    fetch_date: string;
    fetched_at: number;
  }>;
  const wanted = new Set(pairs.map((p) => `${p.origin}-${p.destination}`));
  for (const r of rows) {
    if (wanted.has(`${r.origin}-${r.destination}`)) {
      out.set(`${r.origin}-${r.destination}-${r.fetch_date}`, r.fetched_at);
    }
  }
  return out;
}

/** When any route and date of Qatar's schedule was last read; null when none
 * is on record (the rows are kept ten days past the date they are about). */
export function getQatarLastRead(db: Database): number | null {
  if (!hasTable(db, "qatar_fetch_coverage")) return null;
  const row = db.query("SELECT MAX(fetched_at) AS at FROM qatar_fetch_coverage").get() as {
    at: number | null;
  };
  return row.at;
}

export function pruneQatarEquipmentHistory(db: Database, beforeDate: string): number {
  return db.query("DELETE FROM qatar_equipment_history WHERE service_date < ?").run(beforeDate)
    .changes;
}

export function pruneQatarFetchCoverage(db: Database, beforeDate: string): number {
  return db.query("DELETE FROM qatar_fetch_coverage WHERE fetch_date < ?").run(beforeDate).changes;
}

export const UPCOMING_PRUNE_AGE_SEC = 2 * DAY_SEC;

/**
 * Drop upcoming_flights rows that departed over two days ago. The per-tail
 * DELETE in updateFlights only touches tails the updater still refreshes, so
 * rows for tails that left the queue stayed forever (1,112 of 7,035 in the
 * 2026-08-29 snapshot, some from March) and pinned permalink titles to dead
 * routes. Archives first so departure_log keeps every departure. Returns the
 * pruned count per airline.
 */
export function pruneStaleUpcomingFlights(db: Database, now = unixNow()): Record<string, number> {
  const cutoff = now - UPCOMING_PRUNE_AGE_SEC;
  return db.transaction(() => {
    archivePastDepartures(db, now);
    const rows = db
      .query(
        `SELECT airline, COUNT(*) AS cnt FROM upcoming_flights
         WHERE departure_time < ? GROUP BY airline`
      )
      .all(cutoff) as Array<{ airline: string; cnt: number }>;
    if (rows.length > 0) {
      db.query("DELETE FROM upcoming_flights WHERE departure_time < ?").run(cutoff);
    }
    return Object.fromEntries(rows.map((r) => [r.airline, r.cnt]));
  })();
}

/**
 * Route pairs in /routes order (most equipped departures first), starting at
 * `offset`. /routes renders the first 60; the route-planner hub links the next
 * page so the two surfaces spread internal links over different permalinks.
 */
export function getRankedStarlinkRoutePairs(
  db: Database,
  airline: AirlineFilter,
  offset: number,
  limit: number,
  nowSec = unixNow()
): Array<{ origin: string; destination: string }> {
  return rankedEquippedRoutes(db, airline, nowSec, limit, offset).rows.map(
    ({ origin, destination }) => ({ origin, destination })
  );
}

// ============ /fleet/{slug} aircraft-type pages ============

const TYPE_ROUTE_LIMIT = 12;
const TYPE_FLIGHT_LIMIT = 10;
const TYPE_RECENT_INSTALLS = 12;
// A sheet the hourly scrape hasn't refreshed in two weeks is no longer a
// pipeline, just an old number. Measured against the verifier's own clock, so
// a broken scrape drops the section while snapshot reads stay deterministic.
const SHEET_STALE_SEC = 14 * DAY_SEC;
// "Flights that usually get a {type}": the type must carry most of the flight
// number's observed tail-days, or the list names flights that mostly don't.
const TYPE_FLIGHT_MIN_SHARE = 0.5;
const TYPE_FLIGHT_MIN_OBSERVATIONS = 2;

// One airline-scoped pass each, folded per family in JS: sixteen type pages
// cost two queries, not thirty-two. Exported for the query-plan pins.
// One count per physical departure, credited to the tail currently on it.
export const TYPE_PAGE_ROUTES_SQL = `SELECT d.tail_number AS tail, d.departure_airport AS o,
       d.arrival_airport AS d, COUNT(*) AS n
  FROM (${departureSlotsSql("uf.airline = ?")}) d
  WHERE d.equipped = 1
    AND ${cleanAirportPairSql("d.departure_airport", "d.arrival_airport")}
  GROUP BY 1, 2, 3`;
export const TYPE_PAGE_FLIGHTS_SQL = `SELECT tail_number AS tail, flight_number AS fn,
       COUNT(DISTINCT date(checked_at, 'unixepoch')) AS days
  FROM starlink_verification_log
  WHERE airline = ? AND checked_at > ? AND flight_number IS NOT NULL
    AND ${CLEAN_OBSERVATION_WHERE}
  GROUP BY 1, 2`;
export const TYPE_PAGE_EVENTS_SQL =
  "SELECT tail, MAX(observed_at) AS t FROM pipeline_events WHERE airline = ? GROUP BY tail";

const aircraftPageCache = new WeakMap<
  Database,
  Map<string, { at: number; pages: Map<string, AircraftTypePageData>; rebuilding?: boolean }>
>();
let aircraftPageBuilds = 0;

/** Full type-page passes run so far; tests pin which surfaces may trigger one. */
export function aircraftTypePageBuildCount(): number {
  return aircraftPageBuilds;
}

/** One type page's data, from a per-airline pass cached as long as /fleet's. */
export function getAircraftTypePageData(
  db: Database,
  airline: string,
  slug: string
): AircraftTypePageData | null {
  return aircraftTypePages(db, airline).get(slug) ?? null;
}

/** Whether a type page exists and its Starlink count, from /fleet's cheap
 * per-family pass: the served gate on every permalink must never pay for the
 * ~150ms route/flight/pipeline fold only the type page itself renders. Mirrors
 * the skip in computeAircraftTypePages. */
export function getAircraftTypeGate(
  db: Database,
  airline: string,
  slug: string
): { total: number; starlink: number } | null {
  const def = aircraftPagesFor(airline).find((d) => d.slug === slug);
  if (!def || !AIRLINES[airline]) return null;
  const fam = getFleetPageData(db, [airline]).families.find((f) => f.family === def.family);
  if (!fam || fam.total < minTypeTails(airline, def)) return null;
  return { total: fam.total, starlink: verifiedStarlink(fam.tails).length };
}

/** Builds every airline's type pages so no request pays the first pass. */
export function warmAircraftTypePages(db: Database): void {
  for (const code of Object.keys(AIRLINES)) {
    if (aircraftPagesFor(code).length > 0) aircraftTypePages(db, code);
  }
}

function buildAircraftTypePages(db: Database, airline: string): Map<string, AircraftTypePageData> {
  aircraftPageBuilds++;
  return computeAircraftTypePages(db, airline);
}

// Stale-while-revalidate: an expired pass is served as-is and rebuilt after
// the response, single-flight, so only a cold start renders synchronously.
function aircraftTypePages(db: Database, airline: string): Map<string, AircraftTypePageData> {
  let perDb = aircraftPageCache.get(db);
  if (!perDb) {
    perDb = new Map();
    aircraftPageCache.set(db, perDb);
  }
  const hit = perDb.get(airline);
  if (!hit) {
    const pages = buildAircraftTypePages(db, airline);
    perDb.set(airline, { at: Date.now(), pages });
    return pages;
  }
  if (Date.now() - hit.at >= FLEET_PAGE_TTL_MS && !hit.rebuilding) {
    hit.rebuilding = true;
    const cache = perDb;
    setTimeout(() => {
      try {
        cache.set(airline, { at: Date.now(), pages: buildAircraftTypePages(db, airline) });
      } catch (err) {
        hit.rebuilding = false;
        warn(`${airline}: aircraft type page rebuild failed, serving stale`, err);
      }
    }, 0);
  }
  return hit.pages;
}

/** Equipped tails observed on Starlink. Its listed, not-yet-confirmed tails are
 * listedAwaitingVerification, and the two add up to `equipped` — the family's
 * count on /fleet, /api/fleet-summary and MCP. */
function verifiedStarlink(tails: readonly FleetTail[]): FleetTail[] {
  return tails.filter((t) => t.provider === "starlink");
}

function maxOf(db: Database, sql: string, airline: string): number | null {
  return (db.query(sql).get(airline) as { t: number | null } | null)?.t ?? null;
}

/** Tails the fleet sheet lists in a subfleet ("21C"), of whatever type: a
 * caller keeps those of the subfleet's own type (announced-subfleets.ts). */
export function getSubfleetTails(db: Database, airline: string, code: string): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT TailNumber AS tail FROM starlink_planes
       WHERE airline = ? AND sheet_subfleet = ? ORDER BY TailNumber`
    )
    .all(airline, code) as Array<{ tail: string }>;
  return rows.map((r) => r.tail);
}

function computeAircraftTypePages(
  db: Database,
  airline: string
): Map<string, AircraftTypePageData> {
  const out = new Map<string, AircraftTypePageData>();
  const defs = aircraftPagesFor(airline);
  const cfg = AIRLINES[airline];
  if (defs.length === 0 || !cfg) return out;
  const tracker = cfg.officialTracker;

  const fleet = getFleetPageData(db, [airline]);
  const families = new Map(fleet.families.map((f) => [f.family, f]));
  const tailFamily = new Map(
    fleet.families.flatMap((f) => f.tails.map((t) => [t.tail, t.family] as const))
  );
  // Every row, failed checks included: the log's own "now". The trailing
  // window and the two staleness rules (the install sheet's here, the
  // airline's own tracker's in answerFor) measure against it; the page
  // states the date of its count instead (count-date.ts).
  // A reader that its site refused writes no rows, so its log's clock stops.
  const nowSec = unixNow();
  const readerHeld =
    cfg.verifierBackend === "alaska-json" && readerStatus(db, "alaska_site").state !== "reading";
  const logClock = readerHeld
    ? nowSec
    : maxOf(
        db,
        "SELECT MAX(checked_at) AS t FROM starlink_verification_log WHERE airline = ?",
        airline
      );
  const clock = logClock ?? nowSec;

  // A sheet-tab import stamps one DateFound on a hundred tails under an
  // ordinary gid, so "first seen" and lastmod must skip that day by shape.
  const massDays = new Set(
    excludeMassWriteDays(getDailyInstalls(db, airline)).excluded.map((d) => d.day)
  );
  const listings = db
    .query(
      `SELECT sp.TailNumber AS tail, sp.DateFound AS found, sp.sheet_gid AS gid
       FROM starlink_planes sp WHERE sp.airline = ? AND ${equippedSql("sp")}`
    )
    .all(airline) as Array<{ tail: string; found: string | null; gid: string | null }>;
  const firstSyncDays = flyertalkFirstSyncDays(db);
  const organicFirstSeen = new Map<string, string>();
  for (const r of listings) {
    if (isBulkRow(r.gid, r.found, firstSyncDays)) continue;
    const day = r.found ? r.found.slice(0, 10) : null;
    if (day && massDays.has(day)) continue;
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const prev = organicFirstSeen.get(r.tail);
    if (!prev || day < prev) organicFirstSeen.set(r.tail, day);
  }

  const eventMax = new Map<string, number>();
  if (tableExists(db, "pipeline_events")) {
    const rows = db.query(TYPE_PAGE_EVENTS_SQL).all(airline) as Array<{ tail: string; t: number }>;
    for (const r of rows) eventMax.set(r.tail, r.t);
  }

  // The schedule's own clock, not the verifier's: the two jobs run on
  // different cadences, and "next 48 hours" must not include flights gone.
  const upClock = Math.min(
    nowSec,
    maxOf(
      db,
      `SELECT MAX(last_updated) AS t FROM upcoming_flights WHERE airline = ? AND ${scheduleReadRow()}`,
      airline
    ) ?? nowSec
  );
  const legs = db
    .query(TYPE_PAGE_ROUTES_SQL)
    .all(airline, upClock, upClock + DEPARTURE_WINDOW_SEC) as Array<{
    tail: string;
    o: string;
    d: string;
    n: number;
  }>;
  const pairsByFamily = new Map<string, Map<string, number>>();
  for (const l of legs) {
    const family = tailFamily.get(l.tail);
    if (!family) continue;
    let pairs = pairsByFamily.get(family);
    if (!pairs) {
      pairs = new Map();
      pairsByFamily.set(family, pairs);
    }
    const key = `${l.o}-${l.d}`;
    pairs.set(key, (pairs.get(key) ?? 0) + l.n);
  }

  const observations = db
    .query(TYPE_PAGE_FLIGHTS_SQL)
    .all(airline, clock - TRAILING_WINDOW_SEC) as Array<{
    tail: string;
    fn: string;
    days: number;
  }>;
  const fnTotal = new Map<string, number>();
  const fnByFamily = new Map<string, Map<string, number>>();
  for (const o of observations) {
    const fn = permalinkFlightNumber(cfg, o.fn);
    fnTotal.set(fn, (fnTotal.get(fn) ?? 0) + o.days);
    const family = tailFamily.get(o.tail);
    if (!family) continue;
    let byFn = fnByFamily.get(family);
    if (!byFn) {
      byFn = new Map();
      fnByFamily.set(family, byFn);
    }
    byFn.set(fn, (byFn.get(fn) ?? 0) + o.days);
  }

  const servedRoutes = new Set(
    getSitemapRoutes(db, airline).map((r) => `${r.origin}-${r.destination}`)
  );
  const servedFlights = new Set(
    getSitemapFlights(db, airline as AirlineCode).map((f) => f.flight_number)
  );
  // Alaska's verifier logs Starlink tails only, so its flight list can say
  // "had a Starlink {type}" but never "usually gets a {type}".
  const flightNumbersScope = tenantCopy(airline).checksEveryTail ? "all" : "starlink_only";

  const progress = fleet.progress.filter((r) => r.type_code !== "Totals");
  const unmapped = progress
    .filter((r) => !SHEET_CODE_TO_FAMILY[r.type_code])
    .map((r) => r.type_code);
  if (unmapped.length > 0) {
    debug(`${airline}: unmapped fleet-progress type codes: ${unmapped.join(", ")}`);
  }

  for (const def of defs) {
    const fam = families.get(def.family);
    if (!fam || fam.total < minTypeTails(airline, def)) continue;
    const memberTails = new Set(fam.tails.map((t) => t.tail));
    const providers = emptyProviders();
    for (const t of fam.tails) providers[t.provider]++;
    const starlinkTails = verifiedStarlink(fam.tails);
    const listedTails = fam.tails.filter((t) => t.provider === "starlink_listed");

    let variants: AircraftTypePageData["variants"] = null;
    if (def.variants) {
      const counts = def.variants.map((v) => ({ label: v.label, total: 0, starlink: 0 }));
      let matched = 0;
      for (const t of fam.tails) {
        const i = def.variants.findIndex((v) => v.match.test(t.type));
        if (i < 0) continue;
        matched++;
        counts[i].total++;
        if (isStarlinkProvider(t.provider)) counts[i].starlink++;
      }
      if (matched === fam.total) variants = counts.filter((c) => c.total > 0);
    }

    const firstSeenRows = starlinkTails
      .map((t) => ({ tail: t.tail, date: organicFirstSeen.get(t.tail) }))
      .filter((r): r is { tail: string; date: string } => Boolean(r.date))
      .sort((a, b) => b.date.localeCompare(a.date) || a.tail.localeCompare(b.tail));

    const sheetRows = progress.filter((r) => SHEET_CODE_TO_FAMILY[r.type_code] === def.family);
    let pipeline: AircraftTypePageData["pipeline"] = null;
    let officialTracker: AircraftTypePageData["officialTracker"] = null;
    if (sheetRows.length > 0) {
      const fetchedAt = Math.max(...sheetRows.map((r) => r.fetched_at));
      const asOf = sheetRows.find((r) => r.sheet_updated)?.sheet_updated ?? null;
      if (tracker) {
        // The airline's own counts: an official figure, not a mod-line
        // pipeline (no in-mod or verifying states to show). It ages by the
        // chart's own date, which the page prints, not by our last read: a good
        // chart stays stored for weeks while a misdated one is refused, and
        // home and the odds go on quoting it.
        if (asOf && /^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
          const total = sheetRows.reduce((s, r) => s + (r.total ?? 0), 0);
          const count = sheetRows.reduce((s, r) => s + (r.starlink_complete ?? 0), 0);
          officialTracker = {
            count,
            total,
            all: total > 0 && count === total,
            asOf,
            sourceLabel: tracker.label,
            url: tracker.url,
          };
        }
      } else if (logClock !== null && logClock - fetchedAt > SHEET_STALE_SEC) {
        debug(`${airline} ${def.slug}: fleet-progress sheet stale, pipeline dropped`);
      } else {
        const sum = (k: "total" | "starlink_complete" | "in_mod" | "verification_needed") =>
          sheetRows.reduce((s, r) => s + (r[k] ?? 0), 0);
        pipeline = {
          total: sum("total"),
          starlink_complete: sum("starlink_complete"),
          in_mod: sum("in_mod"),
          verification_needed: sum("verification_needed"),
          sheet_day: oldestSheetDay(sheetRows),
          fetched_at: fetchedAt,
          rows: sheetRows.map((r) => ({
            type_code: r.type_code,
            label: TYPE_DISPLAY[r.type_code] ?? r.type_code,
            total: r.total ?? 0,
            starlink_complete: r.starlink_complete ?? 0,
            in_mod: r.in_mod ?? 0,
            verification_needed: r.verification_needed ?? 0,
          })),
          tails: fleet.progressTails.filter((t) => memberTails.has(t.tail)),
          movements: fleet.movements.filter((m) => memberTails.has(m.tail)),
        };
      }
    }

    const pairs = [...(pairsByFamily.get(def.family) ?? new Map<string, number>())];
    const routes = [...pairs]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, TYPE_ROUTE_LIMIT)
      .map(([key, departures]) => {
        const [origin, destination] = key.split("-");
        return {
          origin,
          destination,
          departures,
          href: servedRoutes.has(key) ? routePlannerPath(origin, destination) : null,
        };
      });

    const flightNumbers = [...(fnByFamily.get(def.family) ?? new Map<string, number>())]
      .map(([fn, obs]) => ({ fn, obs, share: obs / (fnTotal.get(fn) ?? obs) }))
      .filter(
        (f) =>
          CANONICAL_FLIGHT_PERMALINK.test(f.fn) &&
          servedFlights.has(f.fn) &&
          (flightNumbersScope === "starlink_only" ||
            (f.obs >= TYPE_FLIGHT_MIN_OBSERVATIONS && f.share >= TYPE_FLIGHT_MIN_SHARE))
      )
      .sort((a, b) => b.obs - a.obs || a.fn.localeCompare(b.fn, undefined, { numeric: true }))
      .slice(0, TYPE_FLIGHT_LIMIT)
      .map((f) => ({
        flightNumber: f.fn,
        observations: f.obs,
        share: Math.round(f.share * 100) / 100,
        href: `/check-flight/${f.fn}`,
      }));

    // Content dates only: never verified_at (a re-check is not a change),
    // never the fleet-wide movements feed (its row caps make a type's newest
    // entry appear and vanish), never the request clock.
    const stamps = [
      firstSeenRows[0] ? Date.parse(`${firstSeenRows[0].date}T00:00:00Z`) : 0,
      ...fam.tails.map((t) => (eventMax.get(t.tail) ?? 0) * 1000),
    ].filter((t) => Number.isFinite(t) && t > 0);
    const lastmod = stamps.length > 0 ? Math.max(...stamps) : 0;

    out.set(def.slug, {
      airline,
      family: def.family,
      total: fam.total,
      starlink: starlinkTails.length,
      equipped: fam.starlink,
      providers,
      checked: fam.total - providers.unknown - providers.starlink_listed,
      knownOther: providers.viasat + providers.panasonic + providers.thales + providers.none,
      unchecked: providers.unknown,
      unsettled: fam.tails.filter((t) => t.provider === "unknown" && t.read).length,
      tails: fam.tails,
      starlinkTails,
      variants,
      listedAwaitingVerification: listedTails.map((t) => t.tail),
      firstSeen: firstSeenRows.at(-1)?.date ?? null,
      recentInstalls: firstSeenRows.slice(0, TYPE_RECENT_INSTALLS),
      pipeline,
      officialTracker,
      routes,
      routeTotals: {
        departures: pairs.reduce((s, [, n]) => s + n, 0),
        pairs: pairs.length,
      },
      flightNumbers,
      flightNumbersScope,
      lastmodIso: lastmod > 0 ? new Date(lastmod).toISOString() : undefined,
      logClock,
      ...(fam.outsideProgramme ? { outsideProgramme: fam.outsideProgramme } : {}),
      subfleets: announcedSubfleets(airline, def.family).map((sub) => ({
        code: sub.code,
        // A tail of the type only: the sheet's code alone could name another type's row.
        tails: getSubfleetTails(db, airline, sub.code).filter((t) => memberTails.has(t)),
      })),
    });
  }
  return out;
}
