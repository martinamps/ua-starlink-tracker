/**
 * Readers behind /fleet/{tail}: everything the tables hold about one aircraft,
 * and the one rule for which tails have a page worth a search result.
 *
 * A tail has a page when the airline's roster or its Starlink listings name
 * it. The answer comes from the one equipped definition (sql/equipped.ts);
 * this file only adds the wording tiers a single plane needs (a sheet listing
 * our check contradicts, a reading with no listing behind it).
 *
 * Flights exist for tracked tails only: the updater follows the Starlink
 * roster, so a plane without Starlink has no schedule here and its page says
 * nothing about where it flies.
 */

import type { Database } from "bun:sqlite";
import {
  type AnnouncedSubfleet,
  serviceFromSec,
  subfleetInService,
} from "../airlines/announced-subfleets";
import { canonicalPermalinkFor, marketingFlightNumber } from "../airlines/flight-number";
import { AIRLINES, verifierSourceTag } from "../airlines/registry";
import {
  type TypeConversion,
  conversionAnnouncedSec,
  conversionTo,
} from "../airlines/type-conversions";
import { normalizeWifiProvider } from "../observability/metrics";
import type {
  FaaRegistryRow,
  FirstFlight,
  FleetProgressTailRow,
  ReportedInstall,
  SheetModNote,
  UnconfirmedListing,
} from "../types";
import { missedClose } from "../utils/closed-years";
import { type NoVerifiableFlightReason, noVerifiableFlightReason } from "../utils/constants";
import { excludeMassWriteDays } from "../utils/install-rate";
import { modNoteHolds, utcToday } from "../utils/sheet-mod-note";
import {
  TAIL_CHECK_WHERE,
  flyertalkFirstSyncDays,
  getDailyInstalls,
  getDepartureSlots,
  getFaaRegistryByTail,
  getFirstFlights,
  getFleetProgressTails,
  getListedNotCounted,
  isBulkRow,
} from "./database";
import { getSheetModNote, getSheetModNotes } from "./sheet-mod-notes";
import {
  type ShopExitColumns,
  type ShopExitFacts,
  type ShopExitTimeline,
  type ShopExitTimelineColumns,
  shopExitFactsOf,
  shopExitTimelineOf,
} from "./shop-exit";
import {
  FIT_LINE_GID,
  equippedTier,
  foundDay,
  isEquipped,
  shopExitColumnsSql,
  shopExitSql,
  shopExitTimelineColumnsSql,
  tailEvidence,
} from "./sql/equipped";
import { type AirlineFilter, airlineCodes, isCleanAirportPair } from "./sql/fragments";
import { listedOnSql, listedSinceSql } from "./sql/listed-not-counted";
import { DAY_SEC, TRAILING_WINDOW_DAYS, TRAILING_WINDOW_SEC, unixNow } from "./sql/windows";
import { untilWrite } from "./until-write";
import { closedYears } from "./year-close";

/**
 * A US registration as a URL segment: N, then up to five characters. The
 * bound only keeps junk out of the lookup; the roster decides what exists.
 */
const TAIL_SEGMENT_RE = /^N[A-Z0-9]{1,5}$/;

/** How far ahead the page lists a tail's schedule: everything the cache holds. */
const TAIL_UPCOMING_SEC = 7 * DAY_SEC;

/**
 * The span "recent flights" covers. Six days, like the airport pages: the
 * assignment log is pruned seven local days back, so the seventh is partial.
 */
export const TAIL_RECENT_DAYS = 6;

/** The newest listing wins ties only after evidence: a row observed on
 * Starlink, then an unobserved one, then one observed on something else. The
 * same order equippedSql's EXISTS resolves duplicates in. */
const LISTING_ORDER = `CASE WHEN verified_wifi = 'Starlink' THEN 0 WHEN verified_wifi IS NULL THEN 1 ELSE 2 END, id`;

export type TailAnswerKind =
  /** Equipped, and observed carrying Starlink. */
  | "verified"
  /** Equipped by its listing; no observation of our own yet. */
  | "listed"
  /** The sheet lists it and no count includes it (sql/listed-not-counted.ts). */
  | "reported"
  /** Our check read Starlink, but no listing stands behind it. Not counted. */
  | "observed"
  /** Not equipped: settled or observed on something else. */
  | "other"
  | "unchecked";

interface TailClassInput {
  listing: { verified_wifi: string | null; origin?: TailListingOrigin } | null;
  fleet: { starlink_status: string | null; verified_wifi: string | null } | null;
  /** In getListedNotCounted's "tail" scope: a sheet listing no count includes. */
  reported: boolean;
  /** The listing doesn't count yet (listingHeldSql): the sheet's hangar note
   * (modNoteHolds), or the listing rule's hold (database/listing-rule.ts). */
  inMod?: boolean;
  /** The listing's shop exit counts (shopExitSql). */
  shopExit?: boolean;
}

/** The page's answer tier, over the one evidence ranking. An equipped tail's
 * tier is equippedTier, as on the /fleet grid and in the feeds. */
export function classifyTail(i: TailClassInput): TailAnswerKind {
  const evidence = tailEvidence({
    listed: listedEvidence(i.listing),
    fleet: i.fleet,
    inMod: i.inMod,
    shopExit: i.shopExit,
  });
  if (isEquipped(evidence)) {
    return equippedTier({
      listedVerified: evidence === "verified",
      fleetWifi: i.fleet?.verified_wifi,
    });
  }
  if (i.reported) return "reported";
  if (evidence === "fleet_confirmed") return "observed";
  if (evidence === "settled_negative" || evidence === "verified_other") return "other";
  return namedOtherProvider(i.fleet?.verified_wifi) ? "other" : "unchecked";
}

/** A reading that names a provider (or "None") other than Starlink. */
function namedOtherProvider(raw: string | null | undefined): boolean {
  return ["viasat", "panasonic", "thales", "none"].includes(normalizeWifiProvider(raw));
}

/** The listing as the one ranking reads it: our own fit-line listing says so. */
function listedEvidence(
  listing: TailClassInput["listing"]
): { verified_wifi: string | null; fitLine: boolean } | null {
  return (
    listing && { verified_wifi: listing.verified_wifi, fitLine: listing.origin === "fit_line" }
  );
}

/** The provider a non-equipped tail was read on, when a reading names one. */
export function otherProvider(i: Omit<TailClassInput, "reported">): string | null {
  const evidence = tailEvidence({ listed: listedEvidence(i.listing), fleet: i.fleet });
  const raw =
    evidence === "verified_other" && namedOtherProvider(i.listing?.verified_wifi)
      ? i.listing?.verified_wifi
      : i.fleet?.verified_wifi;
  return namedOtherProvider(raw) ? (raw ?? null) : null;
}

/**
 * A tail's page indexes, and joins the sitemap, when it says more than a type
 * and a "no": the plane has Starlink, the sheet reports it, or the install
 * pipeline names it. Every other tail is served to whoever asks and kept out
 * of search, like a thin airport or a type with no signal.
 */
export function tailIndexable(kind: TailAnswerKind, inPipeline: boolean): boolean {
  return kind === "verified" || kind === "listed" || kind === "reported" || inPipeline;
}

/** `n12345`, `12345` or `N12345/` → `N12345` when the airline has that tail; else null. */
export function resolveTail(db: Database, airline: string, segment: string): string | null {
  const upper = segment.toUpperCase();
  const tail = upper.startsWith("N") ? upper : `N${upper}`;
  if (!TAIL_SEGMENT_RE.test(tail)) return null;
  const found = db
    .query(
      `SELECT 1 FROM united_fleet WHERE tail_number = ?1 AND airline = ?2
       UNION ALL
       SELECT 1 FROM starlink_planes WHERE TailNumber = ?1 AND airline = ?2
       LIMIT 1`
    )
    .get(tail, airline);
  return found ? tail : null;
}

/** The tail a ship number names (United's own fleet number: 4041 is
 * N841UA), as the fleet sync stores it; null when no plane of the airline
 * carries it. Three digits read as four with a leading zero. */
export function resolveShip(db: Database, airline: string, ship: string): string | null {
  if (!/^\d{1,4}$/.test(ship)) return null;
  const row = db
    .query(
      `SELECT tail_number FROM united_fleet WHERE ship_number = ?1 AND airline = ?2
       ORDER BY tail_number LIMIT 1`
    )
    .get(ship.padStart(4, "0"), airline) as { tail_number: string } | null;
  return row?.tail_number ?? null;
}

export interface TailListing {
  aircraft: string | null;
  operated_by: string | null;
  fleet: string | null;
  verified_wifi: string | null;
  verified_at: number | null;
  /** YYYY-MM-DD the row joined our list; null when unstamped. */
  found: string | null;
  /** The date is a bulk import's, so the plane was equipped on or before it. */
  foundApprox: boolean;
  /** The day it was listed, where it joined our count later and `found` is
   * that later day (counted-dates.ts); null otherwise. */
  listed_on: string | null;
  /** The closed year it is dated in and wasn't counted at the end of; null for
   * most planes (utils/closed-years.ts). */
  missed_close: number | null;
  /** Since when the community sheet lists an unverified plane (listedSinceSql). */
  listed_since: number | null;
  /** Written by our own discovery rather than the airline's fleet sheet. */
  ownDiscovery: boolean;
  /** What wrote the listing, for an airline whose own check can't say. */
  origin: TailListingOrigin;
}

/**
 * Who named the plane: the fleet sheet, our discovery, a rule that settles a
 * whole type (Alaska's E175s: "type_deterministic", or a seed's "*_seed"), a
 * curated community list ("flyertalk_*"), or our own fit-line listing (the
 * sheet's fit note and our flight data's ferry out of that line).
 */
export type TailListingOrigin = "sheet" | "discovery" | "type_rule" | "community" | "fit_line";

export function listingOrigin(sheetGid: string | null): TailListingOrigin {
  if (sheetGid === "discovery") return "discovery";
  if (sheetGid === FIT_LINE_GID) return "fit_line";
  if (sheetGid === "type_deterministic" || /_seed$/.test(sheetGid ?? "")) return "type_rule";
  if (/^flyertalk_/.test(sheetGid ?? "")) return "community";
  return "sheet";
}

export interface TailFleetRow {
  aircraft_type: string | null;
  fleet: string | null;
  operated_by: string | null;
  starlink_status: string | null;
  verified_wifi: string | null;
  verified_at: number | null;
  ship_number: string | null;
  /** The one Starlink read a first-read count stands on, until the next read. */
  first_read_counted_at: number | null;
}

export interface TailCheck {
  checked_at: number;
  has_starlink: boolean;
  wifi_provider: string;
  flight_number: string | null;
}

export interface TailChecks {
  last: TailCheck | null;
  total: number;
  starlink: number;
  /** Oldest check on record (unix sec); null with none. */
  since: number | null;
  /**
   * The checks made before a day from which the jet flies as something our
   * earlier reads did not see, which a reader must not take for reads of the
   * jet as it flies now. Null where the tail has no such day or no check
   * predates it.
   */
  before: { boundary: ReadsBoundary; total: number; starlink: number } | null;
}

/**
 * The day a tail's earlier reads stop describing it: the airline announced
 * its rebuild as the type it now names (type-conversions.ts), or the subfleet
 * the sheet lists it in, announced with Starlink, began flying
 * (announced-subfleets.ts).
 */
export type ReadsBoundary = { at: number } & (
  | { kind: "rebuild"; conv: TypeConversion }
  | { kind: "service"; subfleet: AnnouncedSubfleet }
);

function readsBoundary(
  airline: string,
  types: { roster: string | null | undefined; listing: string | null | undefined },
  sheetSubfleet: string | null | undefined,
  nowSec: number
): ReadsBoundary | null {
  const conv = conversionTo(airline, [types.roster, types.listing]);
  if (conv) return { kind: "rebuild", conv, at: conversionAnnouncedSec(conv) };
  // Roster first, as tailAircraftTypeSql: the consensus applies the same rule.
  const type = types.roster ?? types.listing;
  const subfleet = subfleetInService(airline, sheetSubfleet, type, nowSec);
  return subfleet ? { kind: "service", subfleet, at: serviceFromSec(subfleet) } : null;
}

export interface TailRecord {
  airline: string;
  tail: string;
  kind: TailAnswerKind;
  /** Named provider behind a "reported" or "other" answer. */
  otherWifi: string | null;
  /** The log's row for a "reported" tail: why it isn't counted. */
  reported: ReportedInstall | null;
  /** The row /fleet marks "sheet lists Starlink, not counted" from, held past
   * the log's window too, where the kind is "other": the page then still says
   * what the sheet lists, so it cannot answer a plain "No" under a marked cell. */
  sheetListing: ReportedInstall | null;
  listing: TailListing | null;
  fleet: TailFleetRow | null;
  checks: TailChecks;
  /** The install pipeline's row, only while the tail is not equipped. */
  pipeline: FleetProgressTailRow | null;
  /** The fleet sheet's Starlink hangar note, only while the tail is not equipped. */
  fitting: SheetModNote | null;
  /** The ferry out of a fit line that the count stands on, while it stands
   * on that alone (sql/equipped.ts, evidence 7). */
  shopExit: ShopExitFacts | null;
  /** The account of a plane counted on its shop exit (shopExitTimelineOf),
   * while it is equipped: the newly-equipped log dates such a plane by the fit
   * line's day, so its own page does too. */
  shopExitTimeline: ShopExitTimeline | null;
  firstFlight: FirstFlight | null;
  faa: FaaRegistryRow | null;
  indexable: boolean;
}

/** Days whose DateFound is an import's, not a find: one sheet-tab load stamps
 * a hundred tails under an ordinary gid, visible only by its shape. */
function massImportDays(db: Database, airline: string): Set<string> {
  return new Set(excludeMassWriteDays(getDailyInstalls(db, airline)).excluded.map((d) => d.day));
}

/**
 * Each tail's newest check (unix sec), by the rule its page's "Latest check"
 * row uses, so a feed that names a tail can carry the same time. A tail with
 * no such check is absent.
 */
export function getLastCheckTimes(
  db: Database,
  airline: string,
  tails: readonly string[]
): Map<string, number> {
  const wanted = [...new Set(tails)];
  if (wanted.length === 0) return new Map();
  const rows = db
    .query(
      `SELECT tail_number, MAX(checked_at) AS at FROM starlink_verification_log
       WHERE airline = ? AND tail_number IN (${wanted.map(() => "?").join(", ")})
         AND ${TAIL_CHECK_WHERE}
       GROUP BY tail_number`
    )
    .all(airline, ...wanted) as Array<{ tail_number: string; at: number }>;
  return new Map(rows.map((r) => [r.tail_number, r.at]));
}

/** What the newest attempt gave: "read" is a check getLastCheckTimes counts. */
export type AttemptResult = "read" | "other_aircraft" | "error" | "no_reading";

/**
 * Each tail's newest attempt by the airline's own verifier (unix sec), clean
 * or not, and what it gave. A read that found another aircraft on the flight
 * restarts the re-read clock but never moves getLastCheckTimes, so without
 * this a feed shows a tail as unread when it was tried on time. Absent: none.
 */
export function getLastAttempts(
  db: Database,
  airline: string,
  tails: readonly string[]
): Map<string, { at: number; result: AttemptResult }> {
  const cfg = AIRLINES[airline];
  const wanted = [...new Set(tails)];
  if (!cfg?.verifierBackend || wanted.length === 0) return new Map();
  const rows = db
    .query(
      `SELECT tail_number, checked_at AS at,
              CASE WHEN tail_confirmed = 0 THEN 'other_aircraft'
                   WHEN error IS NOT NULL THEN 'error'
                   WHEN ${TAIL_CHECK_WHERE} THEN 'read'
                   ELSE 'no_reading' END AS result
       FROM (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY tail_number ORDER BY checked_at DESC, id DESC
         ) AS n
         FROM starlink_verification_log
         WHERE airline = ? AND source = ?
           AND tail_number IN (${wanted.map(() => "?").join(", ")})
       )
       WHERE n = 1`
    )
    .all(airline, verifierSourceTag(cfg), ...wanted) as Array<{
    tail_number: string;
    at: number;
    result: AttemptResult;
  }>;
  return new Map(rows.map((r) => [r.tail_number, { at: r.at, result: r.result }]));
}

interface CheckFlightState {
  /** We hold a coming flight the verifier can look the tail up by. */
  hasFlight: boolean;
  /**
   * With no such flight, why not: we hold no coming flight of the tail
   * (no_coming_flight), only ones under an operator's callsign or with no
   * number (callsign_only), or a numbered one dated after united.com's
   * tomorrow (after_tomorrow). Null exactly when hasFlight.
   */
  reason: NoVerifiableFlightReason | null;
  /** The newest stored departure time of the tail that has passed (unix sec); null with none. */
  lastScheduledAt: number | null;
}

/**
 * Whether United's verifier could try each tail now. It reaches a tail only
 * through a coming flight united.com will answer for, and passes a due tail
 * with none without a row, so a parked plane reads as a re-read that was
 * missed. The test is the verifier's own pick (pickVerifiableFlight over the
 * same table). Discovery asks the flight vendor itself and logs under the
 * same source, so getLastAttempts can still move while this is false.
 *
 * The newest stored departure time that has passed dates the gap, roughly: it
 * is a schedule time, archived or not yet, of any flight number, flown or
 * not. Absent: an airline whose check is not united.com's.
 */
export function getCheckFlightStates(
  db: Database,
  airline: string,
  tails: readonly string[],
  nowSec = unixNow()
): Map<string, CheckFlightState> {
  const wanted = [...new Set(tails)];
  if (AIRLINES[airline]?.verifierBackend !== "united" || wanted.length === 0) return new Map();
  const marks = wanted.map(() => "?").join(", ");
  const coming = db
    .query(
      `SELECT tail_number, flight_number, departure_airport, departure_time
       FROM upcoming_flights
       WHERE airline = ? AND departure_time > ? AND tail_number IN (${marks})
       ORDER BY departure_time ASC`
    )
    .all(airline, nowSec, ...wanted) as Array<{
    tail_number: string;
    flight_number: string | null;
    departure_airport: string;
    departure_time: number;
  }>;
  const comingOf = new Map<string, typeof coming>();
  for (const f of coming) {
    const list = comingOf.get(f.tail_number);
    if (list) list.push(f);
    else comingOf.set(f.tail_number, [f]);
  }
  const left = db
    .query(
      `SELECT tail_number, MAX(at) AS at FROM (
         SELECT tail_number, departed_at AS at FROM departure_log
         WHERE airline = ? AND departed_at <= ? AND tail_number IN (${marks})
         UNION ALL
         SELECT tail_number, departure_time AS at FROM upcoming_flights
         WHERE airline = ? AND departure_time <= ? AND tail_number IN (${marks})
       )
       GROUP BY tail_number`
    )
    .all(airline, nowSec, ...wanted, airline, nowSec, ...wanted) as Array<{
    tail_number: string;
    at: number;
  }>;
  const leftAt = new Map(left.map((r) => [r.tail_number, r.at]));
  return new Map(
    wanted.map((tail) => {
      const reason = noVerifiableFlightReason(comingOf.get(tail) ?? [], nowSec);
      return [
        tail,
        { hasFlight: reason === null, reason, lastScheduledAt: leftAt.get(tail) ?? null },
      ];
    })
  );
}

/**
 * getCheckFlightStates for those of `tails` the verifier re-checks: the ones
 * with a listing row of the airline, whose schedule the flight updater keeps
 * fresh. Any other tail is absent: we keep no schedule for it, so its stored
 * flights say nothing either way.
 */
export function getListedCheckFlightStates(
  db: Database,
  airline: string,
  tails: readonly string[],
  nowSec = unixNow()
): Map<string, CheckFlightState> {
  const wanted = [...new Set(tails)];
  if (AIRLINES[airline]?.verifierBackend !== "united" || wanted.length === 0) return new Map();
  const listed = db
    .query(
      `SELECT DISTINCT TailNumber AS tail FROM starlink_planes
       WHERE airline = ? AND TailNumber IN (${wanted.map(() => "?").join(", ")})`
    )
    .all(airline, ...wanted) as Array<{ tail: string }>;
  return getCheckFlightStates(
    db,
    airline,
    listed.map((r) => r.tail),
    nowSec
  );
}

/** The verifier's own readings of the tail: clean, and confirmed to be this plane. */
function tailChecks(
  db: Database,
  airline: string,
  tail: string,
  boundary: ReadsBoundary | null
): TailChecks {
  const where = `tail_number = ? AND airline = ? AND ${TAIL_CHECK_WHERE}`;
  const boundaryAt = boundary?.at ?? 0;
  const agg = db
    .query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(has_starlink), 0) AS starlink, MIN(checked_at) AS since,
              COALESCE(SUM(checked_at < ?), 0) AS before_total,
              COALESCE(SUM(checked_at < ? AND has_starlink = 1), 0) AS before_starlink
       FROM starlink_verification_log WHERE ${where}`
    )
    .get(boundaryAt, boundaryAt, tail, airline) as {
    total: number;
    starlink: number;
    since: number | null;
    before_total: number;
    before_starlink: number;
  };
  const last = db
    .query(
      `SELECT checked_at, has_starlink, wifi_provider, flight_number
       FROM starlink_verification_log WHERE ${where}
       ORDER BY checked_at DESC LIMIT 1`
    )
    .get(tail, airline) as {
    checked_at: number;
    has_starlink: number;
    wifi_provider: string;
    flight_number: string | null;
  } | null;
  return {
    last: last ? { ...last, has_starlink: last.has_starlink === 1 } : null,
    total: agg.total,
    starlink: agg.starlink,
    since: agg.since,
    before:
      boundary && agg.before_total > 0
        ? { boundary, total: agg.before_total, starlink: agg.before_starlink }
        : null,
  };
}

export function getTailRecord(
  db: Database,
  airline: string,
  tail: string,
  nowSec = unixNow()
): TailRecord | null {
  const fleet = db
    .query(
      `SELECT aircraft_type, fleet, operated_by, starlink_status, verified_wifi, verified_at, ship_number,
              first_read_counted_at
       FROM united_fleet WHERE tail_number = ? AND airline = ?`
    )
    .get(tail, airline) as TailFleetRow | null;
  const row = db
    .query(
      `SELECT aircraft, OperatedBy AS operated_by, fleet, verified_wifi, verified_at,
              DateFound AS found, sheet_gid, sheet_subfleet, listing_hold,
              ${listedOnSql("starlink_planes")} AS listed_on,
              ${listedSinceSql("starlink_planes")} AS listed_since,
              ${shopExitColumnsSql("starlink_planes")},
              ${shopExitTimelineColumnsSql("starlink_planes")}
       FROM starlink_planes WHERE TailNumber = ? AND airline = ?
       ORDER BY ${LISTING_ORDER} LIMIT 1`
    )
    .get(tail, airline) as
    | (Omit<TailListing, "foundApprox" | "missed_close" | "ownDiscovery" | "origin"> & {
        sheet_gid: string | null;
        sheet_subfleet: string | null;
        listing_hold: string | null;
      } & ShopExitColumns &
        ShopExitTimelineColumns)
    | null;
  if (!fleet && !row) return null;

  const found = foundDay(row?.found);
  const listing: TailListing | null = row
    ? {
        aircraft: row.aircraft,
        operated_by: row.operated_by,
        fleet: row.fleet,
        verified_wifi: row.verified_wifi,
        verified_at: row.verified_at,
        found,
        foundApprox:
          found !== null &&
          (isBulkRow(row.sheet_gid, found, flyertalkFirstSyncDays(db)) ||
            massImportDays(db, airline).has(found)),
        listed_on: row.listed_on === row.found ? null : row.listed_on,
        missed_close: missedClose({ tail, day: found }, closedYears(db, airline, nowSec * 1000)),
        listed_since: row.listed_since,
        ownDiscovery: row.sheet_gid === "discovery",
        origin: listingOrigin(row.sheet_gid),
      }
    : null;

  const reportedRow =
    getListedNotCounted(db, airline, { scope: "tail", tail, now: nowSec })[0] ?? null;
  const modNote = getSheetModNote(db, airline, tail, utcToday(nowSec * 1000));
  const kind = classifyTail({
    listing,
    fleet,
    reported: reportedRow !== null,
    inMod: modNoteHolds(modNote, utcToday(nowSec * 1000)) || !!row?.listing_hold,
    shopExit: row?.shop_exit === 1,
  });
  const equipped = kind === "verified" || kind === "listed";
  const fitting = equipped ? null : modNote;
  const sheetListing =
    reportedRow ??
    (row && !equipped
      ? (getListedNotCounted(db, airline, { now: nowSec }).find((r) => r.TailNumber === tail) ??
        null)
      : null);
  const pipeline = equipped
    ? null
    : (getFleetProgressTails(db, airline).find((r) => r.tail === tail) ?? null);
  return {
    airline,
    tail,
    kind,
    otherWifi:
      kind === "reported"
        ? (reportedRow?.observed_wifi ?? null)
        : otherProvider({ listing, fleet }),
    reported: kind === "reported" ? reportedRow : null,
    sheetListing,
    listing,
    fleet,
    checks: tailChecks(
      db,
      airline,
      tail,
      readsBoundary(
        airline,
        { roster: fleet?.aircraft_type, listing: listing?.aircraft },
        row?.sheet_subfleet,
        nowSec
      )
    ),
    pipeline,
    fitting,
    shopExit: equipped ? shopExitFactsOf(row) : null,
    shopExitTimeline: equipped ? shopExitTimelineOf(row) : null,
    firstFlight: equipped ? (getFirstFlights(db, [tail], airline)[0] ?? null) : null,
    faa: getFaaRegistryByTail(db, tail),
    indexable: tailIndexable(kind, pipeline !== null || (fitting !== null && !fitting.unsure)),
  };
}

/** The install pipeline's state where it leads the plane's answer: only where
 * the page would otherwise say "No" or "Not checked yet". */
export const pipelineLead = (
  r: Pick<TailRecord, "kind" | "pipeline">
): FleetProgressTailRow["state"] | null =>
  r.pipeline && (r.kind === "other" || r.kind === "unchecked") ? r.pipeline.state : null;

/**
 * `tail` where its own page says "Not verified yet": the progress sheet has it
 * as fitted and awaiting verification. A flight assigned it then says "Not
 * confirmed" and never a bare "No", as with a listing our check contradicts
 * (getUnconfirmedListing): our last check may be older than the fitting. Of 31
 * planes so marked from 26 Nov to 20 Dec 2026 while united.com still showed
 * another system, 22 later read Starlink, but only 4 of the last 12, so the
 * mark is no reason to say "Probably" either.
 */
export function getAwaitingVerification(
  db: Database,
  airline: AirlineFilter,
  tail: string,
  nowSec = unixNow()
): UnconfirmedListing | null {
  const codes = airlineCodes(airline);
  // Pages ask about every plane they name, and few are on this list.
  const marked = untilWrite(
    db,
    `awaiting:${codes}`,
    () => getFleetProgressTails(db, airline).filter((p) => p.state === "verification_needed"),
    true
  ).find((p) => p.tail === tail);
  if (!marked) return null;
  return untilWrite(
    db,
    `awaiting:${codes}:${tail}:${utcToday(nowSec * 1000)}`,
    () => {
      const r = getTailRecord(db, marked.airline, tail, nowSec);
      const fitting = r?.fitting && !r.fitting.unsure;
      if (!r || fitting || pipelineLead(r) !== "verification_needed") return null;
      return {
        TailNumber: tail,
        observed_wifi: r.otherWifi,
        settled_wifi: null,
        last_read_at: r.checks.last?.checked_at ?? null,
        last_read_wifi: r.checks.last?.wifi_provider ?? null,
        awaiting: true as const,
      };
    },
    true
  );
}

export interface TailFlight {
  /** The marketed number ("UA5212"), as the rest of the site prints it. */
  flight_number: string;
  /** /check-flight/{flight_number} serves. */
  linkable: boolean;
  origin: string;
  destination: string | null;
  departure_time: number;
}

function tailFlight(
  airline: string,
  raw: { flight_number: string; origin: string; destination: string | null; departure_time: number }
): TailFlight {
  const cfg = AIRLINES[airline];
  const fn = cfg ? marketingFlightNumber(cfg, raw.flight_number) : raw.flight_number;
  return {
    flight_number: fn,
    linkable: cfg ? canonicalPermalinkFor(cfg).test(fn) : false,
    origin: raw.origin,
    destination: raw.destination,
    departure_time: raw.departure_time,
  };
}

/** The tail's scheduled departures still ahead, soonest first, one row per departure. */
export function getTailUpcomingFlights(
  db: Database,
  airline: string,
  tail: string,
  nowSec = unixNow()
): TailFlight[] {
  return getDepartureSlots(db, airline, {
    from: nowSec,
    to: nowSec + TAIL_UPCOMING_SEC,
    tail,
  }).map((r) =>
    tailFlight(airline, {
      flight_number: r.slot_flight ?? r.flight_number,
      origin: r.departure_airport,
      destination: r.arrival_airport,
      departure_time: r.departure_time,
    })
  );
}

/**
 * Departures the tail really flew over the last TAIL_RECENT_DAYS, newest
 * first. The assignment log names the flight and the pair; departure_log says
 * the plane left on it. A leg swapped away before departure is never archived,
 * and one the next read found the plane had not left on is withdrawn. One row
 * per departure, however many spellings logged it.
 */
export const TAIL_RECENT_SQL = `SELECT fal.flight_number, fal.departure_airport AS origin,
       fal.arrival_airport AS destination, fal.departure_time
  FROM flight_assignment_log fal
  WHERE fal.tail_number = ? AND fal.departure_time > ? AND fal.departure_time <= ?
    AND fal.airline = ? AND fal.withdrawn_at IS NULL
    AND EXISTS (
      SELECT 1 FROM departure_log dl
      WHERE dl.tail_number = fal.tail_number AND dl.departed_at = fal.departure_time
        AND dl.airport = fal.departure_airport
    )
  ORDER BY fal.departure_time DESC, fal.flight_number`;

export function getTailRecentFlights(
  db: Database,
  airline: string,
  tail: string,
  nowSec = unixNow()
): TailFlight[] {
  const rows = db
    .query(TAIL_RECENT_SQL)
    .all(tail, nowSec - TAIL_RECENT_DAYS * DAY_SEC, nowSec, airline) as Array<{
    flight_number: string;
    origin: string;
    destination: string | null;
    departure_time: number;
  }>;
  const seen = new Set<string>();
  const out: TailFlight[] = [];
  for (const r of rows) {
    const key = `${r.origin}|${r.departure_time}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tailFlight(airline, r));
  }
  return out;
}

export interface TailDepartures {
  days: number;
  total: number;
  /** Most departures first. */
  airports: Array<{ airport: string; departures: number }>;
}

/** Where the tail left from over departure_log's own retention. */
export function getTailDepartures(
  db: Database,
  airline: string,
  tail: string,
  nowSec = unixNow()
): TailDepartures {
  const airports = db
    .query(
      `SELECT airport, COUNT(*) AS departures FROM departure_log
       WHERE tail_number = ? AND departed_at > ? AND departed_at <= ? AND airline = ?
       GROUP BY airport ORDER BY departures DESC, airport`
    )
    .all(tail, nowSec - TRAILING_WINDOW_SEC, nowSec, airline) as Array<{
    airport: string;
    departures: number;
  }>;
  return {
    days: TRAILING_WINDOW_DAYS,
    total: airports.reduce((s, a) => s + a.departures, 0),
    airports,
  };
}

/** A route page exists only for a clean IATA pair. */
export function tailFlightPair(f: TailFlight): { origin: string; destination: string } | null {
  return f.destination && isCleanAirportPair(f.origin, f.destination)
    ? { origin: f.origin, destination: f.destination }
    : null;
}

export interface TailIndexEntry {
  tail: string;
  kind: TailAnswerKind;
  indexable: boolean;
  /** YYYY-MM-DD the tail joined our list, when that date is a real find. */
  found: string | null;
}

/**
 * Every tail that has a page, classified by the page's own rule in one pass:
 * the sitemap, llms.txt and the report's counts read this, so none of them
 * can disagree with the page about which tails index.
 */
export function getTailIndex(db: Database, airline: string, nowSec = unixNow()): TailIndexEntry[] {
  const fleet = new Map(
    (
      db
        .query(
          "SELECT tail_number, starlink_status, verified_wifi FROM united_fleet WHERE airline = ?"
        )
        .all(airline) as Array<{
        tail_number: string;
        starlink_status: string | null;
        verified_wifi: string | null;
      }>
    ).map((r) => [r.tail_number, r])
  );
  const listings = new Map<
    string,
    {
      verified_wifi: string | null;
      found: string | null;
      sheet_gid: string | null;
      listing_hold: string | null;
      shop_exit: number;
    }
  >();
  for (const r of db
    .query(
      `SELECT TailNumber AS tail, verified_wifi, DateFound AS found, sheet_gid, listing_hold,
              CASE WHEN ${shopExitSql("starlink_planes")} THEN 1 ELSE 0 END AS shop_exit
       FROM starlink_planes WHERE airline = ? ORDER BY TailNumber, ${LISTING_ORDER}`
    )
    .all(airline) as Array<{
    tail: string;
    verified_wifi: string | null;
    found: string | null;
    sheet_gid: string | null;
    listing_hold: string | null;
    shop_exit: number;
  }>) {
    if (!listings.has(r.tail)) listings.set(r.tail, r);
  }
  const reported = new Set(
    getListedNotCounted(db, airline, { scope: "tail", now: nowSec }).map((r) => r.TailNumber)
  );
  const pipeline = new Set(getFleetProgressTails(db, airline).map((r) => r.tail));
  const today = utcToday(nowSec * 1000);
  const fitting = new Set(
    getSheetModNotes(db, airline, today)
      .filter((n) => modNoteHolds(n, today))
      .map((n) => n.tail)
  );
  const massDays = massImportDays(db, airline);
  const firstSyncDays = flyertalkFirstSyncDays(db);

  return [...new Set([...fleet.keys(), ...listings.keys()])]
    .filter((tail) => TAIL_SEGMENT_RE.test(tail))
    .sort()
    .map((tail) => {
      const listing = listings.get(tail) ?? null;
      const kind = classifyTail({
        listing: listing && { ...listing, origin: listingOrigin(listing.sheet_gid) },
        fleet: fleet.get(tail) ?? null,
        reported: reported.has(tail),
        inMod: fitting.has(tail) || !!listing?.listing_hold,
        shopExit: listing?.shop_exit === 1,
      });
      const equipped = kind === "verified" || kind === "listed";
      const day = /^\d{4}-\d{2}-\d{2}/.test(listing?.found ?? "")
        ? (listing?.found ?? "").slice(0, 10)
        : null;
      const real =
        day !== null && !massDays.has(day) && !isBulkRow(listing?.sheet_gid, day, firstSyncDays);
      return {
        tail,
        kind,
        indexable: tailIndexable(kind, !equipped && (pipeline.has(tail) || fitting.has(tail))),
        found: equipped && real ? day : null,
      };
    });
}
