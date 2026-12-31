/**
 * The fleet denominator. Every "N of M aircraft" reads M from
 * programmeRoster: the airline's united_fleet rows minus freighters and the
 * programme's declared exclusions (isOutsideProgramme). Each row carries the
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
 * A row that stands only on our own sightings of the tail on a United number
 * (sighted-tails.ts) is there so discovery can read it, not to grow the
 * denominator: it joins the roster once FR24's list or the sheet names it, or
 * once it is equipped, when it counts on both sides like any find.
 */
function readFleetRoster(db: Database, airline: AirlineFilter): RosterTail[] {
  const q = withAirline(
    `WITH newest AS (
       SELECT airline, MAX(last_seen_at) AS seen FROM united_fleet
       WHERE COALESCE(first_seen_source, '') NOT IN ('spreadsheet', 'sighting', 'sheet_future', 'bts')
       GROUP BY airline
     )
     SELECT uf.airline, uf.tail_number, uf.aircraft_type, uf.fleet, uf.operated_by,
            uf.starlink_status, uf.verified_wifi, uf.verified_at, uf.first_seen_at,
            ${tailEquippedSql("uf.tail_number", "uf.airline")} AS equipped,
            ${listedVerifiedSql("uf.tail_number", "uf.airline")} AS listed_verified,
            uf.sighting_only
     FROM united_fleet uf LEFT JOIN newest n ON n.airline = uf.airline
     WHERE (n.seen IS NULL OR uf.last_seen_at >= n.seen - ${LEFT_FLEET_AFTER_SEC}
            OR EXISTS (SELECT 1 FROM starlink_planes _sp
                       WHERE _sp.TailNumber = uf.tail_number AND _sp.airline = uf.airline))`,
    airline,
    "uf"
  );
  const rows = db.query(`${q.sql} ORDER BY uf.tail_number`).all(...q.params) as Array<
    Omit<RosterTail, "family" | "equipped" | "listedVerified"> & {
      equipped: number;
      listed_verified: number;
      sighting_only: number | null;
    }
  >;
  return rows
    .filter((r) => r.sighting_only !== 1 || r.equipped === 1)
    .map(({ sighting_only: _, ...r }) => ({
      ...r,
      family: normalizeAircraftType(r.aircraft_type),
      equipped: r.equipped === 1,
      listedVerified: r.listed_verified === 1,
    }));
}

/** The denominator: roster tails inside the airline's Starlink programme. */
export function programmeRoster(db: Database, airline: AirlineFilter): RosterTail[] {
  return fleetRoster(db, airline).filter((t) => !isOutsideProgramme(t.airline, t.family));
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
