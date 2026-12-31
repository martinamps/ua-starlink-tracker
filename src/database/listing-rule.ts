/**
 * When a United plane counts because the community sheet lists it with
 * Starlink, and our own reads of united.com neither show it nor rule it out:
 * evidence 5 of sql/equipped.ts, "Probably" to a reader.
 *
 * The rule, as scored on every listing the sheet added from 17 Nov to 25 Dec
 * 2026: a listing counts once it has stood for one full day, whatever
 * united.com read before the plane was listed, since such a read may be of
 * the plane before its fit. It is held back while something speaks against
 * it (ListingHold), and it ends when the sheet stops listing the plane: at once
 * where the plane's row says something else, after a day where the row is gone
 * (DROP_WAIT_SECS).
 *
 * Reads made after the listing decide as they always have (first-read.ts,
 * the consensus in database.ts), so this rule only ever fills their silence.
 *
 * What it decides is written on the listing's row, by the sheet's hourly read
 * and the reconcile after it, so every reader sees one answer:
 *  - `listed_at`: when our read first showed the listing that stands. NULL on
 *    a listing from before this was kept, or found by the first read of all,
 *    which this rule leaves alone.
 *  - `listing_hold`: why the listing doesn't count yet; NULL when nothing holds
 *    it. Only a sheet read that still shows the listing ends it, or Starlink
 *    on united.com.
 *  - `reads_count_from`: reads of another provider before this settle nothing
 *    for the tail (listingSpeaksAloneSql). Set only while the listing speaks
 *    alone.
 *  - `missing_since`: the sheet stopped listing the plane then, among so many
 *    at once that a person has to look first (holdDrops). The row stands. Only
 *    planes that count are weighed for this, so a slip that is taken back
 *    before it counts leaves nothing behind (settleDrops in database.ts).
 *  - `row_missing_since`: the first read since the row was last there, on a
 *    listing that stands without one until DROP_WAIT_SECS are over.
 *
 * SHEET_CHANGES_REVIEWED_THROUGH is how that person lets a held batch through.
 */

import type { Database } from "bun:sqlite";
import { normalizeAircraftType } from "../airlines/aircraft-families";
import { announcedSubfleets, serviceFromSec } from "../airlines/announced-subfleets";
import { info } from "../utils/logger";
import { FIRST_READ_MAX_AGE_SECS } from "./first-read";
import { UNITED_OTHER_READ_WHERE, UNITED_STARLINK_READ_WHERE, equippedSql } from "./sql/equipped";
import { independentListingSql, regionalFlapSql } from "./sql/listed-not-counted";
import { DAY_SEC, unixNow } from "./sql/windows";

/** How long the sheet must have listed a plane before the listing counts. */
export const LISTING_WAIT_SECS = DAY_SEC;

/** How long a listing stands once its row is missing. A listing still on its
 * first day, of a plane that doesn't count yet, goes with its row. */
export const DROP_WAIT_SECS = DAY_SEC;

/**
 * More planes than this added, or dropped, inside 24 hours are held for a
 * person, so that a slip in the sheet can't move the count. The most in a day
 * from 17 Nov to 25 Dec 2026 was 8.
 */
export const SHEET_DAILY_LIMIT = 15;

/**
 * Listings and drops up to this moment (unix seconds) have been looked at and
 * stand. To let a held batch through, set it to a time after the batch.
 */
export const SHEET_CHANGES_REVIEWED_THROUGH = Date.parse("2026-12-25T18:30:00Z") / 1000;

/** A mark on the progress workbook holds a listing for this long after we last
 * read it there, so a workbook we can no longer read ends its own marks. */
export const WORKBOOK_MARK_STANDS_SECS = 14 * DAY_SEC;

/** Why a listing doesn't count yet, the one a reader is told first. */
export type ListingHold =
  /** The sheet lists it in a subfleet that is still to be fitted before its first service. */
  | "before_service"
  /** A read of united.com since the listing shows another system. */
  | "other_reading"
  /** The progress workbook has it in the shop, or awaiting verification. */
  | "workbook"
  /** Listed among more planes than SHEET_DAILY_LIMIT in a day. */
  | "many_at_once"
  /** Listed for less than LISTING_WAIT_SECS. */
  | "new";

export interface ListingFacts {
  listedAt: number;
  /** United.com read Starlink since the listing. */
  starlinkSince: boolean;
  /** Our newest read of all shows Starlink, and was recent when the sheet
   * listed the plane: first-read.ts counts the two together at once. */
  starlinkNewest: boolean;
  /** United.com read another system since the listing. */
  otherSince: boolean;
  workbookMark: boolean;
  manyAtOnce: boolean;
  beforeService: boolean;
  /** It counted when this rule began, under a day after it was listed. */
  countedAtStart?: boolean;
}

/** The hold on a listing at `now`, or null when it counts. A Starlink read
 * since the listing, or just before it, hands the plane to the rules on reads
 * (first-read.ts, the consensus). */
export function listingHold(f: ListingFacts, now: number): ListingHold | null {
  if (f.starlinkSince || f.starlinkNewest) return null;
  if (f.beforeService) return "before_service";
  if (f.otherSince) return "other_reading";
  if (f.workbookMark) return "workbook";
  if (f.manyAtOnce) return "many_at_once";
  return now < f.listedAt + LISTING_WAIT_SECS && !f.countedAtStart ? "new" : null;
}

/**
 * The moments in `times` that fall in some 24 hours holding more than
 * SHEET_DAILY_LIMIT of them. Those up to `reviewedThrough` are left out.
 */
export function overDailyLimit(
  times: readonly number[],
  reviewedThrough = SHEET_CHANGES_REVIEWED_THROUGH
): Set<number> {
  const sorted = times.filter((t) => t > reviewedThrough).sort((a, b) => a - b);
  const over = new Set<number>();
  for (let from = 0, to = 0; from < sorted.length; from++) {
    while (to < sorted.length && sorted[to] < sorted[from] + DAY_SEC) to++;
    if (to - from > SHEET_DAILY_LIMIT) for (let i = from; i < to; i++) over.add(sorted[i]);
  }
  return over;
}

type Listing = { tail: string; listed_at: number };
const listingKey = (l: Listing) => `${l.tail} ${l.listed_at}`;

const COUNTED_AT_START_META = "UA:listingsCountedAtRuleStart";

/**
 * Note the listings under a day old that count as this rule begins: a listing
 * used to count at once, and no plane loses a yes only because the rule
 * changed. Run once, before the first settle.
 */
export function noteListingsCountedAtStart(db: Database, now = unixNow()): void {
  const tails = db
    .query(
      `SELECT sp.TailNumber AS tail, sp.listed_at FROM starlink_planes sp
       WHERE sp.airline = 'UA' AND sp.listed_at > ? AND ${independentListingSql("sp")}
         AND ${equippedSql("sp")}`
    )
    .all(now - LISTING_WAIT_SECS) as Listing[];
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    COUNTED_AT_START_META,
    JSON.stringify(tails.map(listingKey))
  );
}

function listingsCountedAtStart(db: Database): Set<string> {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(COUNTED_AT_START_META) as {
    value: string;
  } | null;
  return new Set(row ? (JSON.parse(row.value) as string[]) : []);
}

/** Our reads settle this plane (`sp` with its `uf`), so its listing moves no
 * count and uses up none of the day's limit when it is deleted and put back. */
const READ_DECIDES_SQL = `(sp.verified_wifi IS 'Starlink' OR uf.starlink_status IS 'confirmed'
               OR uf.first_read_counted_at IS NOT NULL)`;

interface ListingRow {
  id: number;
  tail: string;
  listed_at: number;
  listing_hold: ListingHold | null;
  reads_count_from: number | null;
  sheet_subfleet: string | null;
  aircraft: string | null;
  read_decides: number;
  workbook_mark: number;
}

/**
 * Write each listing's hold, and whether earlier reads still count for it.
 * Run by the sheet's read, by the hourly reconcile, and for one `tail` right
 * after a read of it, so a read decides at once. United's sheet only.
 *
 * `listedNow`: the tails the sheet's read has just seen. No other listing's
 * hold ends for want of a reason: one on a tab we can't read may be gone, and
 * one the sheet dropped must never start to count.
 */
export function settleListings(
  db: Database,
  now = unixNow(),
  tail?: string,
  listedNow?: ReadonlySet<string>
): void {
  const rows = db
    .query(
      `SELECT sp.id, sp.TailNumber AS tail, sp.listed_at, sp.listing_hold, sp.reads_count_from,
              sp.sheet_subfleet, COALESCE(uf.aircraft_type, sp.aircraft) AS aircraft,
              ${READ_DECIDES_SQL} AS read_decides,
              EXISTS (
                SELECT 1 FROM fleet_progress_tails wb
                WHERE wb.tail = sp.TailNumber AND wb.airline = sp.airline
                  AND wb.state IN ('in_mod', 'verification_needed') AND wb.fetched_at > ?
              ) AS workbook_mark
       FROM starlink_planes sp
       LEFT JOIN united_fleet uf ON uf.tail_number = sp.TailNumber AND uf.airline = sp.airline
       WHERE sp.airline = 'UA' AND sp.listed_at IS NOT NULL AND ${independentListingSql("sp")}`
    )
    .all(now - WORKBOOK_MARK_STANDS_SECS) as ListingRow[];
  const over = overDailyLimit(rows.filter((r) => !r.read_decides).map((r) => r.listed_at));
  const atStart = listingsCountedAtStart(db);
  const write = db.query(
    "UPDATE starlink_planes SET listing_hold = ?, reads_count_from = ? WHERE id = ?"
  );
  db.transaction(() => {
    for (const r of rows) {
      if (tail && r.tail !== tail) continue;
      let hold: ListingHold | null = null;
      let countFrom: number | null = null;
      if (!r.read_decides) {
        const service = serviceOf(r, now);
        const since = readsSince(db, r.tail, Math.max(r.listed_at, service?.begun ?? 0));
        hold = listingHold(
          {
            listedAt: r.listed_at,
            ...since,
            workbookMark: r.workbook_mark === 1,
            manyAtOnce: over.has(r.listed_at),
            beforeService: service !== null && now < service.begins,
            countedAtStart: atStart.has(listingKey(r)),
          },
          now
        );
        const starlink = since.starlinkSince || since.starlinkNewest;
        if (!hold && !starlink && !listedNow?.has(r.tail)) hold = r.listing_hold;
        if (!hold && !since.starlinkSince && !since.otherSince) countFrom = r.listed_at;
      }
      if (hold === r.listing_hold && countFrom === r.reads_count_from) continue;
      write.run(hold, countFrom, r.id);
      if (hold !== r.listing_hold) {
        const on = new Date(r.listed_at * 1000).toISOString();
        info(
          hold
            ? `Listing of ${r.tail}, first read ${on}, is held: ${hold}`
            : `Listing of ${r.tail}, first read ${on}, is held no longer`,
          { tail: r.tail }
        );
      }
    }
  })();
}

/**
 * The planes on their first day on United's sheet: listed less than
 * LISTING_WAIT_SECS ago and, as far as our stamps tell, never listed before,
 * whatever holds the listing. A plane that was dropped and listed again has
 * its first day behind it, unless that earlier listing is under a day old too:
 * united_fleet keeps the start of a listing for a week over a drop
 * (sheet_listed_at), and past that only the drop itself.
 *
 * Without those listed among more than SHEET_DAILY_LIMIT in a day, whatever
 * holds each: so many at once are likelier a slip in the sheet than news.
 */
export function listingsOnFirstDay(db: Database, now = unixNow()): Set<string> {
  // Back by one more day, for the listings that share 24 hours with today's.
  const rows = db
    .query(
      `SELECT sp.TailNumber AS tail, sp.listed_at, ${READ_DECIDES_SQL} AS read_decides,
              sp.missing_since IS NULL
                AND COALESCE(uf.sheet_listed_at, sp.listed_at) > ?1
                AND (uf.listing_dropped_at IS NULL OR uf.sheet_listed_at < sp.listed_at) AS first
       FROM starlink_planes sp
       LEFT JOIN united_fleet uf ON uf.tail_number = sp.TailNumber AND uf.airline = sp.airline
       WHERE sp.airline = 'UA' AND sp.listed_at > ?1 - ${DAY_SEC} AND ${independentListingSql("sp")}`
    )
    .all(now - LISTING_WAIT_SECS) as (Listing & { read_decides: number; first: number })[];
  const over = overDailyLimit(rows.filter((r) => !r.read_decides).map((r) => r.listed_at));
  return new Set(rows.filter((r) => r.first === 1 && !over.has(r.listed_at)).map((r) => r.tail));
}

/** The first service of the announced subfleet the sheet lists the plane in, or
 * null. `begun` is where its reads start to count: those from before are of
 * the plane before its fit, once that day has come (preServiceReadSql). */
function serviceOf(r: ListingRow, now: number): { begins: number; begun: number } | null {
  const sub = announcedSubfleets("UA", normalizeAircraftType(r.aircraft)).find(
    (s) => s.code === r.sheet_subfleet
  );
  if (!sub) return null;
  const begins = serviceFromSec(sub);
  return { begins, begun: now >= begins ? begins : 0 };
}

/** Our clean reads of united.com on the tail from `from` on. "No Wi-Fi" is no
 * reading of another system while the regional flap holds (regionalFlapSql). */
function readsSince(
  db: Database,
  tail: string,
  from: number
): Pick<ListingFacts, "starlinkSince" | "starlinkNewest" | "otherSince"> {
  const read = (where: string) =>
    db
      .query(
        `SELECT 1 FROM starlink_verification_log
         WHERE tail_number = ?1 AND airline = 'UA' AND checked_at >= ?2 AND ${where} LIMIT 1`
      )
      .get(tail, from) !== null;
  const newest = db
    .query(
      `SELECT has_starlink, checked_at FROM starlink_verification_log
       WHERE tail_number = ? AND airline = 'UA' AND source = 'united' AND tail_confirmed = 1
         AND error IS NULL AND COALESCE(wifi_provider, '') <> ''
       ORDER BY checked_at DESC, id DESC LIMIT 1`
    )
    .get(tail) as { has_starlink: number | null; checked_at: number } | null;
  const starlink = {
    starlinkSince: read(UNITED_STARLINK_READ_WHERE),
    starlinkNewest:
      newest?.has_starlink === 1 && newest.checked_at > from - FIRST_READ_MAX_AGE_SECS,
  };
  const named = read(
    `${UNITED_OTHER_READ_WHERE} AND COALESCE(TRIM(wifi_provider), '') NOT IN ('', 'None')`
  );
  if (named) return { ...starlink, otherSince: true };
  const none = read(`${UNITED_OTHER_READ_WHERE} AND TRIM(wifi_provider) = 'None'`);
  if (!none) return { ...starlink, otherSince: false };
  const flap = db
    .query(`SELECT ${regionalFlapSql("tail_number = ?1 AND airline = 'UA'")} AS holds`)
    .get(tail) as { holds: number };
  return { ...starlink, otherSince: flap.holds !== 1 };
}

/**
 * SQL: the sheet's listing of the tail counts, and nothing has been read on
 * united.com since. Older reads of another provider then settle nothing: they
 * are of the plane before the sheet said it was fitted.
 */
export function listingSpeaksAloneSql(tail: string, airline: string): string {
  return `EXISTS (SELECT 1 FROM starlink_planes _lr WHERE _lr.TailNumber = ${tail}
        AND _lr.airline = ${airline} AND _lr.reads_count_from IS NOT NULL)`;
}

/** A sheet row the read no longer lists with Starlink. */
export interface MissingRow {
  tail: string;
  /** When an earlier read first missed it, on a listing that stood since then. */
  missing_since: number | null;
}

/**
 * Of the listed planes this read no longer lists, those that stay because too
 * many went at once. `accepted` holds the moments of the drops let through
 * before: twenty planes taken off five at a time are still twenty.
 */
export function holdDrops(
  missing: readonly MissingRow[],
  accepted: readonly number[],
  now: number
): Set<string> {
  const at = (m: MissingRow) => m.missing_since ?? now;
  const over = overDailyLimit([...accepted, ...missing.map(at)]);
  return new Set(missing.filter((m) => over.has(at(m))).map((m) => m.tail));
}
