/**
 * The one rule for "the community sheet lists this tail with Starlink and we
 * don't count it", and why. The complement of equipped.ts over independent
 * listings: every such listing is either equipped, here with a reason, or a
 * regional flap (below), so no sheet-listed tail can sit on neither public
 * list. /api/mismatches, the newly-equipped panel and feed, the /fleet mark
 * and the tail pages all read it through getListedNotCounted.
 *
 * Nothing here feeds a count: a row exists only when no listing of the tail
 * satisfies equippedSql.
 */

import type { ListingHold } from "../listing-rule";
import { FIT_LINE_GID, UNITED_STARLINK_READ_WHERE, equippedSql, tailEquippedSql } from "./equipped";
import { sheetSaysStarlink } from "./fragments";
import { TRAILING_WINDOW_SEC } from "./windows";

export type UncountedReason =
  /** No verdict of ours stands on the listing: never read since it appeared, or too few reads. */
  | "awaiting_check"
  /** No verdict of ours stands, and the sheet's own note says the jet is in
   * the shop for its fit, or due in for a shop visit (equipped.ts, evidence 4). */
  | "fit_pending"
  /** The sheet has listed it for less than a day (listing-rule.ts). */
  | "new_listing"
  /** The community progress workbook has it in the shop, or awaiting verification. */
  | "workbook_mark"
  /** The sheet listed it among more planes than we let through in a day. */
  | "many_at_once"
  /** Our check reads a named other provider. */
  | "other_provider"
  /** Our check reads no Wi-Fi, and has never read Starlink on the tail, or
   * not for so long that the regional flap is over (regionalFlapSql). */
  | "no_wifi";

/** A Starlink listing we didn't derive ourselves: not discovery, not a type
 * rule, not our own fit-line listing. */
export function independentListingSql(sp = ""): string {
  const col = (name: string) => (sp ? `${sp}.${name}` : name);
  return `COALESCE(${col("sheet_gid")}, '') NOT IN ('discovery', 'type_deterministic', '${FIT_LINE_GID}')
  AND ${sheetSaysStarlink(col("wifi"))}`;
}

/**
 * SQL: the day the plane of the row aliased `sp` was listed. Its DateFound,
 * unless it joined the count later and is dated by that (counted-dates.ts).
 */
export function listedOnSql(sp: string): string {
  return `COALESCE((SELECT _cp.listed_on FROM counted_planes _cp
    WHERE _cp.tail = ${sp}.TailNumber AND _cp.airline = ${sp}.airline
      AND _cp.date_found = ${sp}.DateFound), ${sp}.DateFound)`;
}

/**
 * SQL: since when (unix seconds) the community sheet lists the United plane of
 * the row aliased `sp`, for a count that rests on that listing: our first read
 * of it, or the day it was listed (listedOnSql) where that wasn't kept, 0 with
 * neither. NULL on any other row, a verified one included.
 */
export function listedSinceSql(sp: string): string {
  return `CASE WHEN ${sp}.airline = 'UA' AND ${sp}.verified_wifi IS NULL AND ${independentListingSql(sp)}
    THEN COALESCE(${sp}.listed_at, CAST(strftime('%s', ${listedOnSql(sp)}) AS INTEGER), 0) END`;
}

/** SQL over starlink_verification_log (unqualified columns): a clean "no Wi-Fi" read on united.com. */
const UNITED_NONE_READ_WHERE = `tail_confirmed = 1 AND has_starlink = 0
  AND source = 'united' AND error IS NULL AND wifi_provider = 'None'`;

/**
 * When the flap is over. In our checks of united.com from 20 Nov to 20 Dec
 * 2026 (verify_plane spans, budget-held turns left out: they read nothing),
 * no tail read "None" after a Starlink read, and of the 125 tails that read
 * "None" only N641SY had ever read Starlink: 2 of its 58 checks since
 * 7 September, and every one of its 19 from 22 Nov read "None". The
 * unbounded flap kept it counted. The August runs kept no lengths, so nothing measured
 * sizes the end. It takes the bar SUSTAINED_OTHER (database.ts) already sets
 * for a named provider to overturn a Starlink history: a month with no
 * Starlink read and ten "None" reads since the last one. Past it, "None" is
 * evidence again. Counted, not spanned, so a burst of re-reads can't end it,
 * and the month runs to our newest "None" read, not to today, so days without
 * a check can't either.
 */
const REGIONAL_FLAP_ENDS = { quietSec: TRAILING_WINDOW_SEC, minNoneObs: 10 };

/**
 * SQL, true while united.com's regional flap holds for a tail: united.com
 * flips regional jets between Starlink and "not offered", and in the Aug-2026
 * log every one of 34 runs of 3+ "None" after a Starlink read went back to
 * Starlink, while tails with no Starlink read kept "None" for good (N786SK,
 * 20 of 20). So a "None" read is no evidence on a tail with a Starlink read
 * on united.com, until REGIONAL_FLAP_ENDS. The consensus discounts by it (and
 * on an established Starlink history whatever it says, database.ts
 * DISCOUNT_UNITED_NONE_AFTER_STARLINK) and uncountedReason hides by it: "no
 * Wi-Fi" is lasting exactly when it is false.
 *
 * `ofTail` scopes the log's unqualified columns to the tail (and its airline),
 * and may be correlated.
 */
export function regionalFlapSql(ofTail: string): string {
  const lastStarlink = `(SELECT MAX(checked_at) FROM starlink_verification_log
      WHERE ${ofTail} AND ${UNITED_STARLINK_READ_WHERE})`;
  return `(${lastStarlink} IS NOT NULL AND NOT (
      SELECT COUNT(*) >= ${REGIONAL_FLAP_ENDS.minNoneObs}
        AND MAX(checked_at) - ${lastStarlink} >= ${REGIONAL_FLAP_ENDS.quietSec}
      FROM starlink_verification_log
      WHERE ${ofTail} AND ${UNITED_NONE_READ_WHERE} AND checked_at > ${lastStarlink}))`;
}

/** SQL: the starlink_planes row aliased `sp` is an independent listing of a tail no listing equips. */
export function listedNotCountedSql(sp: string): string {
  return `${independentListingSql(sp)}
    AND NOT (${equippedSql(sp)})
    AND NOT ${tailEquippedSql(`${sp}.TailNumber`, `${sp}.airline`)}`;
}

const isNoWifi = (wifi: string) => /^none$/i.test(wifi.trim());

export interface UncountedInput {
  /** The listing's own verdict (starlink_planes.verified_wifi). */
  listingWifi: string | null;
  /** The roster's reading when it settled the tail 'negative', else null. */
  settledWifi: string | null;
  /** regionalFlapSql holds: a "None" read on the tail is no evidence yet. */
  regionalFlap: boolean;
  /** A hangar or induction note holds the listing (modHoldSql). */
  noteHolds?: boolean;
  /** The listing rule's own hold (starlink_planes.listing_hold). */
  hold?: ListingHold | null;
  /** The newest reading of another system since the listing, which no verdict
   * has settled: the "other_reading" hold's. */
  readSince?: string | null;
}

/** Holds whose reason stands over an older reading of ours. */
const HOLD_REASON: Partial<Record<ListingHold, UncountedReason>> = {
  new: "new_listing",
  workbook: "workbook_mark",
  many_at_once: "many_at_once",
};

/**
 * Why a listed, uncounted tail is uncounted; null for the regional flap, which
 * stays off every list. The reading that stands is the listing's own verdict;
 * a listing that reads Starlink under a negative settle defers to the settle,
 * as tailEvidence does. A listing with no verdict is awaiting our check even
 * when the roster holds an older "not Starlink": that reading predates the
 * listing or has aged out, and says nothing about the install the sheet reports.
 * Unless the sheet's own note says the install is under way or still ahead:
 * then that is why.
 */
export function uncountedReason(i: UncountedInput): {
  reason: UncountedReason;
  observedWifi: string | null;
} | null {
  const flap = (wifi: string | null) => !!wifi && isNoWifi(wifi) && i.regionalFlap;
  const held = i.hold && !i.noteHolds ? HOLD_REASON[i.hold] : undefined;
  if (held && !flap(i.listingWifi) && !flap(i.settledWifi)) {
    return { reason: held, observedWifi: null };
  }
  if (i.hold === "other_reading" && !i.listingWifi && !i.settledWifi && i.readSince) {
    const reason = isNoWifi(i.readSince) ? "no_wifi" : "other_provider";
    return { reason, observedWifi: i.readSince };
  }
  if (i.listingWifi === null) {
    if (flap(i.settledWifi)) return null;
    return { reason: i.noteHolds ? "fit_pending" : "awaiting_check", observedWifi: null };
  }
  const standing = i.listingWifi === "Starlink" ? i.settledWifi : i.listingWifi;
  if (!standing || standing === "Starlink") return { reason: "awaiting_check", observedWifi: null };
  if (isNoWifi(standing)) {
    return flap(standing) ? null : { reason: "no_wifi", observedWifi: standing };
  }
  return { reason: "other_provider", observedWifi: standing };
}
