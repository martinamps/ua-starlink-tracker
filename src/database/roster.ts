/**
 * The fleet denominator. Every "N of M aircraft" reads M from
 * programmeRoster: the airline's united_fleet rows minus freighters and the
 * programme's declared exclusions (isOutsideProgramme). Where a second source
 * is stored, as United's is, a row counts on two signs of three that the plane
 * flies for the airline (fliesForAirline). Each row carries the
 * one equipped flag (sql/equipped.ts), so numerators come from the same pass.
 *
 * The headline total (getTotalCount, meta totalAircraftCount) behind the
 * homepage, badge, fleet-summary API and MCP get_fleet_stats is this roster's
 * count, cached in meta by refreshFleetMeta. That holds for UA too: the hourly
 * sheet scrape writes the sheet's own tally first, but only as the floor for
 * an airline with no roster rows; updateDatabase ends in refreshFleetMeta,
 * which overwrites it (tests/fleet-denominator.test.ts). The cache is also
 * refreshed at boot and after every fleet sync, so a change to a programme's
 * exclusions moves every surface together, without waiting on the sheet.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES, isOutsideProgramme } from "../airlines/registry";
import { normalizeAircraftType } from "../observability/metrics";
import { requestMemo } from "../utils/ttl-cache";
import { listedVerifiedSql, tailEquippedSql } from "./sql/equipped";
import { type AirlineFilter, withAirline } from "./sql/fragments";

export interface RosterTail {
  airline: string;
  tail_number: string;
  aircraft_type: string | null;
  /** normalizeAircraftType(aircraft_type). */
  family: string;
  fleet: string;
  operated_by: string | null;
  starlink_status: string;
  verified_wifi: string | null;
  verified_at: number | null;
  /** When the tail's row was made, unix seconds: about when it joined the fleet
   * list, or the day the list itself was built. */
  first_seen_at: number;
  equipped: boolean;
  /** A listing names Starlink, so the tail is evidence tier "verified" rather
   * than "listed". Equipped either way; only the display differs. */
  listedVerified: boolean;
}

/** Every roster row in scope, in-programme or not, tail order. Read once per
 * request: a hub home asks for it about twenty times. */
export function fleetRoster(db: Database, airline: AirlineFilter): RosterTail[] {
  const scope = typeof airline === "string" || airline === undefined ? airline : airline.join(",");
  return requestMemo(db, `fleetRoster:${scope ?? "*"}`, () => readFleetRoster(db, airline)).slice();
}

/**
 * How long a tail can be missing from its airline's fleet source before it
 * leaves the roster. The fleet sync re-stamps last_seen_at on every tail the
 * source lists, daily, so a tail this far behind the airline's newest stamp
 * has left the source's fleet: retired, sold, or moved to another airline
 * (Republic's E170s fly for American; N27602 is Boeing's own MAX 10).
 * Measured against the airline's newest stamp, not the clock, so a sync
 * outage drops nobody. That stamp leaves out rows the sheet (its Future tab
 * too), a sighting or the government's flight file created: they are stamped
 * once, the day they arrive, and
 * would otherwise move it while the sync is down. A tail a Starlink list
 * names stays: the sheet is evidence too.
 */
export const LEFT_FLEET_AFTER_SEC = 14 * 24 * 3600;

/**
 * How long a tail stays on the sheet's roll after the last read that had it
 * there, measured to the newest whole read. A row deleted by mistake, or cut
 * and pasted while we read, is back long before that.
 */
export const SHEET_ROLL_STANDS_SEC = 14 * 24 * 3600;

/**
 * How long a flight for the airline speaks for a tail that its fleet list
 * names and the sheet doesn't, measured to the newest such flight of any tail.
 * A heavy check takes a plane out of service for weeks, not for two months.
 */
export const FLOWN_STANDS_SEC = 60 * 24 * 3600;

interface RosterRow extends Omit<RosterTail, "family" | "equipped" | "listedVerified"> {
  equipped: number;
  listed_verified: number;
  sighting_only: number | null;
  sheet_tab_at: number | null;
  flown_at: number | null;
  page_at: number | null;
  /** The airline's fleet list still names it (LEFT_FLEET_AFTER_SEC). */
  in_source: number;
  /** A Starlink list of any kind names it. */
  starlink_listed: number;
  /** The airline's newest of each stamp, over all its tails. */
  newest_sheet: number | null;
  newest_flown: number | null;
  newest_page: number | null;
}

/**
 * Two signs of three put a tail in the airline's fleet: its fleet list, the
 * community sheet's working tabs, and a flight of the airline's that we saw it
 * fly (fleet-standing.ts writes the last two, the flight as flown_at from our
 * flight lookups and page_at from united.com). Until a sheet read is stored,
 * which is always so for airlines without one, the fleet list alone decides.
 *
 *  - The list names it: it counts, unless the sheet has had two weeks to list
 *    it and doesn't, and we haven't seen it fly lately either. A plane on any
 *    Starlink list, or equipped, is never left out for that.
 *  - The list doesn't, or the row stands only on a sighting (sighted-tails.ts),
 *    the Future tab or the government's flights: it counts once the sheet has
 *    it on a working tab and we have seen it fly for the airline (for a type
 *    outside the programme on a row that only sightings made, the government's
 *    file will do, stampOutsideFlights). From then on the sheet decides,
 *    however long ago that flight was, so a quiet schedule feed or united.com
 *    refusing our checks takes no such plane out.
 *
 * Both limits are measured to the newest stamp of the same source, and days
 * that source was quiet don't count, so one that stops changes nothing.
 */
function fliesForAirline(r: RosterRow): boolean {
  const listed = r.in_source === 1 || r.starlink_listed === 1;
  if (listed && r.equipped === 1) return true;
  const stands = (at: number | null, newest: number | null, sec: number) =>
    at !== null && newest !== null && at >= newest - sec;
  const onSheet = stands(r.sheet_tab_at, r.newest_sheet, SHEET_ROLL_STANDS_SEC);
  if (!listed || r.sighting_only === 1) {
    return onSheet && (r.flown_at ?? r.page_at) !== null && !!r.aircraft_type;
  }
  return (
    r.starlink_listed === 1 ||
    r.newest_sheet === null ||
    onSheet ||
    r.first_seen_at >= r.newest_sheet - SHEET_ROLL_STANDS_SEC ||
    stands(r.flown_at, r.newest_flown, FLOWN_STANDS_SEC) ||
    stands(r.page_at, r.newest_page, FLOWN_STANDS_SEC)
  );
}

function readRosterRows(db: Database, airline: AirlineFilter): RosterRow[] {
  const q = withAirline(
    `WITH newest AS (
       SELECT airline, MAX(sheet_tab_at) AS sheet, MAX(flown_at) AS flown, MAX(page_at) AS page,
              MAX(CASE WHEN COALESCE(first_seen_source, '')
                         NOT IN ('spreadsheet', 'sighting', 'sheet_future', 'bts')
                       THEN last_seen_at END) AS seen
       FROM united_fleet GROUP BY airline
     )
     SELECT uf.airline, uf.tail_number, uf.aircraft_type, uf.fleet, uf.operated_by,
            uf.starlink_status, uf.verified_wifi, uf.verified_at, uf.first_seen_at,
            ${tailEquippedSql("uf.tail_number", "uf.airline")} AS equipped,
            ${listedVerifiedSql("uf.tail_number", "uf.airline")} AS listed_verified,
            uf.sighting_only, uf.sheet_tab_at, uf.flown_at, uf.page_at,
            n.sheet AS newest_sheet, n.flown AS newest_flown, n.page AS newest_page,
            (n.seen IS NULL OR uf.last_seen_at >= n.seen - ${LEFT_FLEET_AFTER_SEC}) AS in_source,
            EXISTS (SELECT 1 FROM starlink_planes _sp
                    WHERE _sp.TailNumber = uf.tail_number AND _sp.airline = uf.airline) AS starlink_listed
     FROM united_fleet uf LEFT JOIN newest n ON n.airline = uf.airline WHERE 1=1`,
    airline,
    "uf"
  );
  return db.query(`${q.sql} ORDER BY uf.tail_number`).all(...q.params) as RosterRow[];
}

function readFleetRoster(db: Database, airline: AirlineFilter): RosterTail[] {
  return readRosterRows(db, airline)
    .filter(fliesForAirline)
    .map(
      ({
        sighting_only: _only,
        sheet_tab_at: _sheet,
        flown_at: _flown,
        page_at: _page,
        in_source: _source,
        starlink_listed: _listed,
        newest_sheet: _newestSheet,
        newest_flown: _newestFlown,
        newest_page: _newestPage,
        ...r
      }) => ({
        ...r,
        family: normalizeAircraftType(r.aircraft_type),
        equipped: r.equipped === 1,
        listedVerified: r.listed_verified === 1,
      })
    );
}

/** The planes of the airline's fleet list that a sheet roll lacks, leaving out
 * those that count whatever the sheet says. */
export function listMinusRoll(db: Database, airline: string, roll: ReadonlySet<string>): string[] {
  return readRosterRows(db, airline)
    .filter(
      (r) =>
        r.in_source === 1 &&
        r.sighting_only !== 1 &&
        r.starlink_listed !== 1 &&
        r.equipped !== 1 &&
        !roll.has(r.tail_number) &&
        !isOutsideProgramme(r.airline, normalizeAircraftType(r.aircraft_type))
    )
    .map((r) => r.tail_number);
}

/** The tail is in the airline's total, not only on its fleet pages. */
export function inProgramme(t: RosterTail): boolean {
  return !isOutsideProgramme(t.airline, t.family);
}

/** The denominator: roster tails inside the airline's Starlink programme. */
export function programmeRoster(db: Database, airline: AirlineFilter): RosterTail[] {
  return fleetRoster(db, airline).filter(inProgramme);
}

export interface RosterCount {
  total: number;
  equipped: number;
}

/**
 * A tenant's programme as the airline itself counts it: its own programme
 * roster plus the partner-operated families its programme names
 * (programmePartners). Only the tenant's headline and /fleet read this; every
 * per-airline count stays on programmeRoster so cross-airline sums never see a
 * partner tail twice.
 */
export function tenantProgrammeRoster(db: Database, code: string): RosterTail[] {
  const partners = AIRLINES[code]?.programmePartners?.partners ?? [];
  return [
    ...programmeRoster(db, code),
    ...partners.flatMap((p) =>
      programmeRoster(db, p.airline).filter((t) => p.families.includes(t.family))
    ),
  ];
}

/**
 * The airline's own by-type chart, as stored with the chart's own date, for
 * the case where it counts more aircraft than this site can name by tail.
 */
export interface AirlineChartCount {
  connected: number;
  total: number;
  /** The chart's own "last updated" date, YYYY-MM-DD. Printed beside the count. */
  asOf: string;
  sourceLabel: string;
  url: string;
  /** Per family, the aircraft the chart counts beyond the tails named here. */
  unnamed: Array<{ family: string; count: number }>;
  /** Families where the fleet list and the chart differ in size; `chart` is
   * null for a family the chart leaves out. */
  rosterDiff: Array<{ family: string; ours: number; chart: number | null }>;
}

/**
 * Where the airline's chart counts more aircraft than this site names by
 * tail: per type of its own, and over its mainline jets. Independent of the
 * headline, so a type's gap shows even while the totals happen to agree.
 */
export interface AirlineChartGaps {
  /** The chart's own "last updated" date, YYYY-MM-DD. */
  asOf: string;
  /** Types the chart counts more of than are named here. `total` is the
   * chart's own fleet size for the type. */
  types: Array<{ family: string; connected: number; total: number; named: number }>;
  /** The airline's own mainline jets, chart against named tails; null unless
   * the chart counts more. */
  mainline: { connected: number; named: number } | null;
}

/**
 * The airline's chart, type by type, beside this site's fleet list. Unlike
 * the two above it is there whenever a chart passes its bounds, whichever
 * count is ahead, so a sentence on a whole type can be held to both.
 */
export interface AirlineChartTypes {
  /** The chart's own "last updated" date, YYYY-MM-DD. */
  asOf: string;
  types: Array<{
    family: string;
    /** The chart's grouping: express, mainline_nb, mainline_wb, partner. */
    segment: string;
    connected: number;
    total: number;
    /** Aircraft of the type on our fleet list, and those counted with Starlink. */
    ours: RosterCount;
  }>;
}

export interface ProgrammeHeadline extends RosterCount {
  noun: string;
  /** One row per partner slice, for the hero's segment list. */
  partners: Array<RosterCount & { label: string }>;
  /** Set by programmeHeadlineWithChart (airline-count.ts); null or absent
   * when the airline's chart counts no more than the named tails. */
  airlineCount?: AirlineChartCount | null;
  /** Set alongside airlineCount; null or absent when no type runs ahead. */
  chartGaps?: AirlineChartGaps | null;
  /** Set alongside airlineCount; null or absent without a chart that passes. */
  chartTypes?: AirlineChartTypes | null;
  /** Set alongside airlineCount: a chart is stored and fails its bounds
   * today, so no figure of it shows and nothing may be said in its place. */
  chartRefused?: boolean;
}

/** The tenant headline over tenantProgrammeRoster; null for an airline with no
 * programme partners, whose headline stays on its per-airline figures. */
export function programmeHeadline(db: Database, code: string): ProgrammeHeadline | null {
  const cfg = AIRLINES[code]?.programmePartners;
  if (!cfg) return null;
  const tally = (tails: readonly RosterTail[]): RosterCount => ({
    total: tails.length,
    equipped: tails.filter((t) => t.equipped).length,
  });
  const all = tenantProgrammeRoster(db, code);
  return {
    ...tally(all),
    noun: cfg.noun,
    partners: cfg.partners.map((p) => ({
      label: p.label,
      ...tally(all.filter((t) => t.airline === p.airline && p.families.includes(t.family))),
    })),
  };
}

/** Totals keyed by `keyOf`, in first-seen order. */
export function countRoster(
  tails: readonly RosterTail[],
  keyOf: (t: RosterTail) => string
): Map<string, RosterCount> {
  const out = new Map<string, RosterCount>();
  for (const t of tails) {
    const key = keyOf(t);
    const acc = out.get(key) ?? { total: 0, equipped: 0 };
    acc.total++;
    if (t.equipped) acc.equipped++;
    out.set(key, acc);
  }
  return out;
}
