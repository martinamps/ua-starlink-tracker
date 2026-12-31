#!/usr/bin/env bun
/**
 * Sync ship numbers from the public mainline fleet spreadsheet into
 * united_fleet.ship_number. United.com shows ship numbers (#3237) instead of
 * tail numbers (N14237) for mainline flights, so the verifier needs this
 * mapping to resolve which aircraft it actually scraped.
 *
 * CSV columns: Model, Reg #, AC #, ...
 *   col[1] = tail number, col[2] = ship number
 */

import type { Database } from "bun:sqlite";
import { AIRLINES } from "../airlines/registry";
import { initializeDatabase, setMeta, updateShipNumber } from "../database/database";
import { recordSyncOutcome } from "../database/source-health";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { BROWSER_USER_AGENT } from "../utils/constants";
import { info, error as logError, warn } from "../utils/logger";

const SHIP_SHEET_ID = "1ZlYgN_IZmd6CSx_nXnuP0L0PiodapDRx3RmNkIpxXAo";
const SHIP_SHEET_GIDS = [
  0, 1, 948315825, 735685210, 3, 4, 5, 6, 70572532, 7, 8, 10, 12, 15, 13, 2098141434,
];

async function fetchSheet(gid: number): Promise<string> {
  const url = `https://docs.google.com/spreadsheets/d/${SHIP_SHEET_ID}/export?format=csv&gid=${gid}`;
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9",
      "Accept-Language": "en-US,en;q=0.5",
      "Cache-Control": "no-cache",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for gid=${gid}`);
  return res.text();
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (const ch of line) {
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export type ShipSyncStatus = "error" | "partial" | "noop" | "success";

export interface ShipSyncResult {
  status: ShipSyncStatus;
  fetchedGids: number;
  failedGids: number;
  rowsSeen: number;
  changed: number;
}

export const SHIP_NUMBERS_SYNCED_AT = "ship_numbers_synced_at";

/** Per-gid fetch failures are absorbed so one bad tab never costs the rest,
 * which is exactly why the outcome has to be counted: without it a run where
 * every tab 403s looked identical to a clean one. */
export function shipSyncStatus(r: Omit<ShipSyncResult, "status">): ShipSyncStatus {
  if (r.fetchedGids === 0) return "error";
  if (r.failedGids > 0) return "partial";
  return r.changed === 0 ? "noop" : "success";
}

/** The shape united.com's own number is read in (united-starlink-checker.ts). */
const SHIP_NUMBER = /^\d{3,4}$/;

/** The last three digits of United's ship number are the registration's on
 * nearly every 737, 757-300 and 787. It is no rule for the Airbuses, 767s and
 * 777s, so it only decides between two tails that claim one number. */
const numberFitsTail = (ship: string, tail: string) =>
  tail.replace(/\D/g, "").endsWith(ship.slice(-3));

/**
 * Each tail's ship number once no two tails hold one. On 23 Dec 2026 the sheet
 * had 7496 on N17496 and on N37498: the wrong plane's page showed it, and a
 * united.com page for #7496 was read as whichever of the two came last out of
 * the database. The number stays with the one claimant it fits; where it fits
 * none or several, nobody holds it. A tail that loses it is left with none: the
 * number it should have is in no source we read.
 */
export function settleShipNumbers(claims: ReadonlyMap<string, string>): Map<string, string | null> {
  const claimants = new Map<string, string[]>();
  for (const [tail, ship] of claims) claimants.set(ship, [...(claimants.get(ship) ?? []), tail]);
  const settled = new Map<string, string | null>();
  for (const [ship, tails] of claimants) {
    const fits = tails.length > 1 ? tails.filter((t) => numberFitsTail(ship, t)) : tails;
    for (const tail of tails) {
      settled.set(tail, fits.length === 1 && fits[0] === tail ? ship : null);
    }
    if (tails.length > 1) {
      warn(
        `Ship number ${ship} is on ${tails.join(" and ")}; ${fits.length === 1 ? `kept for ${fits[0]}` : "kept for neither"}`
      );
    }
  }
  return settled;
}

export async function syncShipNumbers(deps: {
  db: Database;
  fetchSheet?: (gid: number) => Promise<string>;
}): Promise<ShipSyncResult> {
  const { db } = deps;
  const fetchGid = deps.fetchSheet ?? fetchSheet;
  const counts = { fetchedGids: 0, failedGids: 0, rowsSeen: 0, changed: 0 };
  const roster = db.query("SELECT tail_number, ship_number FROM united_fleet").all() as Array<{
    tail_number: string;
    ship_number: string | null;
  }>;
  const known = new Set(roster.map((r) => r.tail_number));
  const claims = new Map<string, string>();

  for (const gid of SHIP_SHEET_GIDS) {
    let csv: string;
    try {
      csv = await fetchGid(gid);
      counts.fetchedGids++;
    } catch (err) {
      counts.failedGids++;
      logError(`Failed to fetch ship sheet gid=${gid}`, err);
      continue;
    }

    const lines = csv.split("\n");
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const cols = parseCsvLine(lines[i]);
      const tail = cols[1]?.replace(/"/g, "").trim();
      // "3479*": the sheet marks some cells for a footnote.
      const ship = cols[2]?.replace(/["*†‡]/g, "").trim();
      if (!tail || !ship || !AIRLINES.UA.tailPattern.test(tail)) continue;
      if (!SHIP_NUMBER.test(ship)) continue;
      counts.rowsSeen++;
      if (known.has(tail)) claims.set(tail, ship);
    }
  }
  const onSheet = new Set(claims.values());
  db.transaction(() => {
    for (const { tail_number: tail, ship_number: ship } of roster) {
      if (!ship || claims.has(tail)) continue;
      // Stored in another shape before this read asked for one.
      if (!SHIP_NUMBER.test(ship)) {
        counts.changed += updateShipNumber(db, tail, null);
        continue;
      }
      // Not met this time: its tab failed to load and its claim stands, or the
      // sheet has dropped it, and then a number it gives another tail is free.
      if (counts.failedGids > 0 || !onSheet.has(ship)) claims.set(tail, ship);
      else counts.changed += updateShipNumber(db, tail, null);
    }
    for (const [tail, ship] of settleShipNumbers(claims)) {
      counts.changed += updateShipNumber(db, tail, ship);
    }
  })();

  const status = shipSyncStatus(counts);
  metrics.increment(COUNTERS.SCRAPER_SYNC, {
    source: "ship_numbers",
    airline: normalizeAirlineTag("UA"),
    status,
  });
  // "noop" means the tabs loaded and nothing changed, which is a good read,
  // unless they loaded with no ship rows in them at all.
  recordSyncOutcome(
    db,
    "ship_numbers",
    "UA",
    status === "noop" ? (counts.rowsSeen > 0 ? "success" : "empty") : status
  );
  const summary = `${counts.fetchedGids}/${SHIP_SHEET_GIDS.length} sheets, ${counts.rowsSeen} rows, ${counts.changed} changed`;
  if (status === "error") {
    throw new Error(`Ship number sync failed: ${summary}`);
  }
  setMeta(db, SHIP_NUMBERS_SYNCED_AT, new Date().toISOString(), "UA");
  info(`Ship number sync ${status}: ${summary}`);
  return { status, ...counts };
}

if (import.meta.main) {
  syncShipNumbers({ db: initializeDatabase() })
    .then((r) => {
      console.log(`Ship numbers ${r.status}: ${r.changed} changed of ${r.rowsSeen} rows`);
    })
    .catch((err) => {
      logError("Ship number sync failed", err);
      process.exit(1);
    });
}
