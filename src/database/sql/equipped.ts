/**
 * The one definition of "this tail has Starlink", as a SQL predicate and its
 * JS twin. Headline counts, /fleet families, type pages, hub cards, the verdict
 * engine and the assignment log all read it from here; tests/equipped.test.ts
 * pins the two forms to each other.
 *
 * The evidence, strongest first:
 *  1. united_fleet settled the tail 'negative' — the verifier's own
 *     observation. Outranks any listing, whatever it says. A settle read
 *     before the airline announced the tail's rebuild as a Starlink type is
 *     no observation of the rebuilt jet: the hourly sweep drops it
 *     (database.ts rebuiltUnreadNegatives), so every reader of the settle
 *     sees the same. Nor are reads of another provider from before the
 *     service start of a subfleet the airline announced with Starlink, on a
 *     tail of its type the sheet lists in it (announced-subfleets.ts): from
 *     that day no consensus counts them (preServiceReadSql), and the sweep
 *     drops a settle they made (preServiceNegatives).
 *  2. starlink_planes.verified_wifi names another provider: listed, then
 *     observed on something else.
 *  3. starlink_planes.verified_wifi = 'Starlink': listed and observed.
 *  4. listed and never observed, while the sheet's own hangar note says the
 *     jet is in for its Starlink fit, or that it is due in for a shop visit
 *     (an induction note, held from then through the visit) (sheet_mod_notes,
 *     holding). The listing ran ahead of the install: not
 *     equipped until the note lapses or we observe Starlink. A note never
 *     outranks an observation, so a stranger's cell can only withdraw the
 *     sheet's own unobserved listing; an induction note yields to a single
 *     Starlink read, since the jet can't be flying with it otherwise. Nor
 *     does a United listing count while the listing rule holds it: listed for
 *     less than a day, or with something else against it
 *     (database/listing-rule.ts, starlink_planes.listing_hold).
 *  5. listed (sheet, discovery, type rule, community guide), not yet observed.
 *     On United, whose site our checks read, a reader is told "Probably".
 *     Not our own fit-line listing (FIT_LINE_GID): until our checks settle
 *     Starlink on it, that one counts only as 7.
 *  6. not listed, but united_fleet says 'confirmed' (a settle the listing
 *     hasn't caught up with). Evidence, not equipped: every count starts
 *     from the listing.
 *  7. United only: a listing names the jet and our own flight data shows it
 *     leaving a measured Starlink fit line on a ferry number (shop_exit,
 *     shopExitSql), tied to that fit by the sheet's listing within three
 *     days of the ferry, or by the sheet's own fit note for the jet at that
 *     same line where the line takes one (SHOP_EXIT_LINES' fitNote), from a
 *     line still open when the ferry left (SHOP_EXIT_LINES' closedAt). The listing is the sheet's, or one of our own that
 *     database/fit-line-listing.ts writes on the note and the exit before
 *     the sheet lists the jet. Outranks 1, 2 and 4 for five days from the
 *     ferry's departure, not counting the time when neither the sheet nor
 *     united.com could be read (shopExitEndSql), and nothing after: then the
 *     tail is whatever the rest of this ranking says. Never outranks 3 or 5,
 *     which already count it for good.
 * Equipped = 3, 5 or 7.
 */

import type { StarlinkStatus, WifiProvider } from "../../types";
import { DAY_SEC, unixNow } from "./windows";

export type TailEvidence =
  | "settled_negative"
  | "verified_other"
  | "verified"
  | "in_mod"
  | "listed"
  | "fleet_confirmed"
  | "shop_exit"
  | "unknown";

export interface TailEvidenceInput {
  /** The tail's starlink_planes row, or null when it isn't listed. `fitLine`:
   * the row is our own fit-line listing (FIT_LINE_GID). */
  listed: { verified_wifi: string | null; fitLine?: boolean } | null;
  /** The tail's united_fleet row, or null when it isn't on the roster. */
  fleet: { starlink_status: string | null } | null;
  /** A hangar note holds for the tail: modHoldSql, or its twin modNoteHolds. */
  inMod?: boolean;
  /** The listing's shop exit counts: shopExitSql, or its twin shopExitCounts. */
  shopExit?: boolean;
}

export function tailEvidence({ listed, fleet, inMod, shopExit }: TailEvidenceInput): TailEvidence {
  const ranked = rankedEvidence({ listed, fleet, inMod });
  return listed && shopExit && !isEquipped(ranked) ? "shop_exit" : ranked;
}

function rankedEvidence({ listed, fleet, inMod }: TailEvidenceInput): TailEvidence {
  if (fleet?.starlink_status === "negative") return "settled_negative";
  // Our own fit-line listing is no listing of its own until our checks settle
  // Starlink on it: it counts only through its exit (fitLineUnconfirmedSql).
  if (listed && !(listed.fitLine && listed.verified_wifi !== "Starlink")) {
    if (listed.verified_wifi === null) return inMod ? "in_mod" : "listed";
    return listed.verified_wifi === "Starlink" ? "verified" : "verified_other";
  }
  return fleet?.starlink_status === "confirmed" ? "fleet_confirmed" : "unknown";
}

export function isEquipped(e: TailEvidence): boolean {
  return e === "verified" || e === "listed" || e === "shop_exit";
}

/**
 * The fit lines whose ferry departures count a listed United tail, by the
 * airport the ferry leaves and the jet's type, each with its record
 * (SHOP_EXIT_RECORD). A line joins on its first month, 8 Nov to 8 Dec 2026:
 * Melbourne's 737 MAX 9s 11 of 11, Wichita's 737-800s 3 of 3 and 737 MAX 8s 2
 * of 2. A pair with fewer clean cases, or none, waits for united.com:
 * Wichita's 737-900s went 1 of 2 (N32404 still read Thales a week after its
 * exit), and a line we have not measured counts nothing yet. The station is
 * where the ferry leaves, not the one the install pipeline names for the
 * tail: the pipeline named Wilmington, OH for both jets that left Wichita on
 * 7 Dec. A new line joins here once its own exits are measured; the exits are
 * kept whether they count or not (database/shop-exit.ts), so the measure can
 * be read from our own tables.
 *
 * Nothing closes a line by itself: a person sets closedAt. One miss does not,
 * since the site can be slower than our five days: Wichita's 737-800s were
 * closed on their second in a row, N12221 and then N12238. A miss is a jet
 * whose five days ran out while united.com answered us and named the old
 * provider. One the site gave us no answer on is not.
 *
 * While united.com is silent no miss can be seen. Until it answers, two other
 * signs take a miss's place: the community sheet drops a jet and does not list
 * it again, or the progress workbook still has it in the shop or waiting to be
 * verified when its five days are over. Two jets in a row, as they left the
 * line, close it, whichever of the three each one shows. The five days are the
 * count's own (shopExitEndSql): they run while the sheet can be read, and
 * stand still while neither it nor united.com can. A list we could not read by
 * then says nothing against a jet.
 *
 * A closed line keeps its row, so the counts it made and took back keep their
 * account.
 */
export const SHOP_EXIT_LINES: ReadonlyArray<{
  station: string;
  /** normalizeAircraftType's family. */
  family: string;
  record: { starlink: number; of: number };
  /**
   * Unix seconds: the line's exits count only where the ferry left before
   * this. Set by hand when a line's record breaks (above), so the exits it
   * counted before keep their own account, a correction included, while a later
   * exit is an unmeasured line's: it counts nothing, and is on no likely list,
   * until our checks of united.com read Starlink on the jet.
   */
  closedAt?: number;
  /**
   * The sheet's fit note at this line ties an exit (fitNoteTiesSql), so the
   * jet can count before the sheet lists it. Not at Wichita's 737-800s: in
   * the 18 Dec 2026 fit-line backtest the note there gave none of the 6
   * earlier finds, and its one early count, N12221, never read Starlink and
   * was taken back on 19 Dec. The line was left out after that miss. There
   * the sheet's listing alone ties the exit.
   */
  fitNote: boolean;
}> = [
  // Not Starlink: N27511, out on 20 Dec, listed, and Viasat on all four days
  // we read it after.
  { station: "MLB", family: "B737-MAX9", record: { starlink: 20, of: 21 }, fitNote: true },
  // Closed after two misses. N12221 left on UA3873 on 14 Dec and its count was
  // taken back on 19 Dec; N12238 left on the same flight number on 20 Dec at
  // 08:05Z, never read Starlink either, and was counted until 25 Dec. The
  // close is dated after that second ferry, not after the first miss: the
  // site did count N12238, so its pages and its flights of those days have to
  // keep saying that the count was taken back.
  {
    station: "IAB",
    family: "B737-800",
    record: { starlink: 3, of: 5 },
    closedAt: Date.UTC(2026, 11, 20, 12) / 1000,
    fitNote: false,
  },
  // Not Starlink, and not a miss either: N37295, last read (as Viasat) 76 hours
  // after our lookups first showed its ferry, on 22 Dec. N17596 took 87.
  { station: "IAB", family: "B737-MAX8", record: { starlink: 5, of: 6 }, fitNote: true },
];

/**
 * The days SHOP_EXIT_LINES' records cover: of the listed tails our flight data
 * saw leave the line on a ferry number while united.com still named the old
 * provider, how many our checks read Starlink on by the last day. It ends on
 * 25 Dec 2026 because united.com stopped answering our checks that day at
 * 17:48 UTC, so no later exit can be scored. The pages give both days, so the
 * figures stay true as they age. To carry a record on once the site answers,
 * move the last day and both numbers together; tests/shop-exit-record.test.ts
 * holds them to the planes, one by one.
 */
export const SHOP_EXIT_RECORD = { from: "2026-11-08", to: "2026-12-25" } as const;

/** The lines whose exits count today: every line not closed. */
export const OPEN_SHOP_EXIT_LINES = SHOP_EXIT_LINES.filter((l) => l.closedAt === undefined);

/**
 * How far apart the sheet's listing and the ferry's departure may be for the
 * two to speak of the same fit. Every exit in the month measured was first
 * seen between 16 hours before the listing and the listing itself, and the
 * latest departure, N17306's rescheduled ferry, came about a day and a half
 * after it. A listing that sat for weeks before a shop visit is not this case.
 */
export const SHOP_EXIT_LISTING_SECS = 72 * 3600;

/**
 * How long a shop-exit count stands, from the ferry's departure: the clock
 * starts when the jet leaves, not when our flight data first lists the
 * ferry, which was up to 1.6 days earlier. The slowest fits we can time read
 * Starlink on united.com 80, 87 and 102 hours after our lookups first showed
 * the ferry (N17413, N17596, N17306). N17306's was put off and left 1.6 days
 * after that, about 2.6 days before the read. Past the five days the count
 * ends: a tail whose reads still name its old provider is taken back, and one
 * that has read Starlink stands on that read.
 *
 * The five days are time in which the sheet or united.com could have confirmed
 * the jet. While neither can be read the clock stands (shopExitEndSql): their
 * silence says nothing then, and 33 of the 37 jets counted this way from 19 Nov
 * to 25 Dec 2026 did read Starlink. A list that is read and that nobody edits
 * is no such silence: a slow week looks the same, and the pages say after
 * LIST_QUIET_DAYS that the list stands still.
 */
export const SHOP_EXIT_STANDS_SECS = 5 * DAY_SEC;

/**
 * The longest a shop-exit count stands however long the silence, from the
 * ferry's departure, so a jet counted wrongly cannot stay for good. It spans
 * the longest silence of the sheet so far (21 days to 17 Nov 2026) with the
 * five days around it.
 */
export const SHOP_EXIT_LONGEST_SECS = 30 * DAY_SEC;

/**
 * The sources that can confirm a counted jet (source-health.ts: those that
 * decide United's count), and how long after the newest good read of either
 * the clock still runs: the hours after which each counts as quiet there. A
 * failed read or a restart is over long before.
 */
export const SHOP_EXIT_CONFIRMED_BY = ["sheet_scrape", "united_site"] as const;
export const SHOP_EXIT_UNREAD_SECS = 6 * 3600;

/** The stored exit, as united_fleet carries it (database/shop-exit.ts writes it). */
export interface ShopExitStamp {
  /** The roster row's airline; a stamp is only ever written on United's. */
  airline?: string | null;
  /** The ferry's departure (unix sec), as our flight data last showed it. */
  shop_exit_at: number | null;
  shop_exit_station: string | null;
  shop_exit_family: string | null;
  /** When a later lookup, still before the ferry was due, no longer listed it. */
  shop_exit_withdrawn_at?: number | null;
  /** How long the clock has stood in silences that are over (shopExitEndSql). */
  shop_exit_stood_secs?: number | null;
  /** When the sheet's listing of a tail we didn't hold as Starlink was noted. */
  sheet_listed_at: number | null;
  /** When the listing that stands now was noted, where the sheet dropped the
   * tail and listed it again within the week sheet_listed_at still holds. */
  sheet_relisted_at?: number | null;
}

/**
 * JS twin of shopExitLineSql: an exit out of `station` on a jet of `family`,
 * its ferry leaving at `departsAt`, is from a line and type that count.
 */
export function shopExitLineCounts(
  station: string | null,
  family: string | null,
  departsAt: number
): boolean {
  const line = SHOP_EXIT_LINES.find((l) => l.station === station && l.family === family);
  return line !== undefined && (line.closedAt === undefined || departsAt < line.closedAt);
}

/** The pairs whose exits the sheet's fit note may tie (SHOP_EXIT_LINES' fitNote). */
const FIT_NOTE_PAIRS: ReadonlySet<string> = new Set(
  SHOP_EXIT_LINES.filter((l) => l.fitNote).map((l) => `${l.station} ${l.family}`)
);

/**
 * The sheet's fit note for the tail as sheet_mod_notes stores it from the
 * sheet's latest read, for shopExitCounts: whatever the note, present or not
 * (null).
 */
export interface FitNoteInput {
  station: string;
  /** YYYY-MM-DD */
  started: string;
  unsure: boolean;
  induction?: boolean;
}

/**
 * JS twin of shopExitSql: the listing (its airline and sheet_gid), the
 * tail's roster row (the stamp) and the sheet's fit note for the tail, if
 * any, make a shop-exit count at `nowSec`. `standsFrom` is the value of
 * SHOP_EXIT_STANDS_FROM_SQL.
 */
export function shopExitCounts(
  listing: { airline?: string | null; sheet_gid?: string | null } | null,
  stamp: ShopExitStamp | null | undefined,
  nowSec = unixNow(),
  note: FitNoteInput | null = null,
  standsFrom: number | null = null
): boolean {
  if (!listing || listing.airline !== "UA" || !stamp) return false;
  if (stamp.airline != null && stamp.airline !== listing.airline) return false;
  if (["discovery", "type_deterministic"].includes(listing.sheet_gid ?? "")) return false;
  const at = stamp.shop_exit_at;
  if (at === null || stamp.shop_exit_withdrawn_at != null) return false;
  if (!shopExitLineCounts(stamp.shop_exit_station, stamp.shop_exit_family, at)) return false;
  const stood = stamp.shop_exit_stood_secs ?? 0;
  const near = (t: number | null | undefined) =>
    t != null && t >= at - SHOP_EXIT_LISTING_SECS && t <= at + SHOP_EXIT_LISTING_SECS + stood;
  const tied =
    near(stamp.sheet_listed_at) || near(stamp.sheet_relisted_at) || fitNoteTies(note, stamp, at);
  return tied && shopExitEnd(at, stood, nowSec, standsFrom) > nowSec;
}

/** JS twin of shopExitEndSql, for a ferry that was not withdrawn. */
function shopExitEnd(at: number, stood: number, nowSec: number, standsFrom: number | null): number {
  const longest = at + SHOP_EXIT_LONGEST_SECS;
  const due = at + SHOP_EXIT_STANDS_SECS + stood;
  const standing = standsFrom !== null && nowSec > standsFrom && due > standsFrom;
  return standing ? longest : Math.min(due, longest);
}

/** JS twin of fitNoteTiesSql. */
function fitNoteTies(note: FitNoteInput | null, stamp: ShopExitStamp, exitAt: number): boolean {
  return (
    note !== null &&
    FIT_NOTE_PAIRS.has(`${stamp.shop_exit_station} ${stamp.shop_exit_family}`) &&
    note.station === stamp.shop_exit_station &&
    !note.unsure &&
    !note.induction &&
    note.started <= new Date(exitAt * 1000).toISOString().slice(0, 10)
  );
}

/** SQLite's own clock, in unix seconds. */
export const SQL_NOW = "CAST(strftime('%s', 'now') AS INTEGER)";

/**
 * SQL over the united_fleet row aliased `uf`: its stamp is from a line and
 * type that count, and tied to that fit: by the sheet's listing within
 * SHOP_EXIT_LISTING_SECS, or by the sheet's fit note at the line the ferry
 * left (fitNoteTiesSql). Whether it stands or has ended is the caller's clock.
 */
export function shopExitTiedSql(uf: string): string {
  return `${shopExitLineSql(uf)}
          AND (COALESCE(${listingNearExitSql(uf)}, 0) OR ${fitNoteTiesSql(uf)})`;
}

/**
 * SQL over the united_fleet row aliased `uf`: the sheet's latest read carries
 * a fit note for the jet at the very station its ferry left ("MLB Mod SL
 * 12/4/26 ERS 12/6" and a ferry out of MLB), one the sheet is sure of, not
 * an induction (a jet due in, its work ahead), and begun no later than the
 * ferry's day. The sheet clears such a note in the same edit that lists the
 * jet (51 of 57 fits, 25 Nov to 18 Dec 2026), so the note and the exit
 * together come before the listing (fit-line backtest, 18 Dec). Only at the
 * pairs SHOP_EXIT_LINES marks fitNote. The note as the sheet still carries
 * it, whatever its return date says: past that date the jet is late, not
 * done. A note gone from the sheet, doubted, or moved to another station no
 * longer ties.
 */
export function fitNoteTiesSql(uf: string): string {
  return `(${pairInSql(uf, FIT_NOTE_PAIRS)} AND EXISTS (
          SELECT 1 FROM sheet_mod_notes _fit
          WHERE _fit.tail_number = ${uf}.tail_number AND _fit.airline = ${uf}.airline
            AND _fit.station = ${uf}.shop_exit_station
            AND _fit.unsure = 0 AND _fit.induction = 0
            AND _fit.started <= date(${uf}.shop_exit_at, 'unixepoch')))`;
}

/**
 * SQL over the united_fleet row aliased `uf`: the ferry left within
 * SHOP_EXIT_LISTING_SECS of the sheet's listing, its first in the week or the
 * one that stands now. A stranger's early listing, dropped and put back as
 * the jet leaves the line, is still the listing of that fit: N17413, listed 8
 * Dec, dropped on the 9th, listed again hours before its 12 Dec ferry, went
 * uncounted on the first listing's time alone. NULL only where the first is.
 */
function listingNearExitSql(uf: string): string {
  return `(${notedNearExitSql(uf, "sheet_listed_at")}
          OR COALESCE(${notedNearExitSql(uf, "sheet_relisted_at")}, 0))`;
}

/**
 * A listing after the ferry may come later by the time neither source could be
 * read: made in that time, we could only note it once the sheet answered.
 */
function notedNearExitSql(uf: string, noted: "sheet_listed_at" | "sheet_relisted_at"): string {
  return `${uf}.${noted} BETWEEN ${uf}.shop_exit_at - ${SHOP_EXIT_LISTING_SECS}
            AND ${uf}.shop_exit_at + ${SHOP_EXIT_LISTING_SECS} + COALESCE(${uf}.shop_exit_stood_secs, 0)`;
}

/**
 * SQL: the listing the exit's account is dated from. The first listing while
 * the exit ties to it, so a relisting later that week moves no date of an
 * exit already counted; the relisting only where the exit ties to it alone.
 */
function listingNotedSql(uf: string): string {
  return `CASE WHEN ${notedNearExitSql(uf, "sheet_listed_at")}
            THEN ${uf}.sheet_listed_at
            ELSE COALESCE(${uf}.sheet_relisted_at, ${uf}.sheet_listed_at) END`;
}

/**
 * SQL over the united_fleet row aliased `uf`: its stamp is from a line and
 * type that count, an open one or a closed one the ferry left before it
 * closed (SHOP_EXIT_LINES).
 */
export function shopExitLineSql(uf: string): string {
  const pair = `(${uf}.shop_exit_station || ' ' || ${uf}.shop_exit_family)`;
  const open = OPEN_SHOP_EXIT_LINES.map((l) => `'${l.station} ${l.family}'`).join(", ");
  const closed = SHOP_EXIT_LINES.filter((l) => l.closedAt !== undefined).map(
    (l) => ` OR (${pair} = '${l.station} ${l.family}' AND ${uf}.shop_exit_at < ${l.closedAt})`
  );
  return `(${pair} IN (${open})${closed.join("")})`;
}

function pairInSql(uf: string, pairs: ReadonlySet<string>): string {
  const list = [...pairs].map((p) => `'${p}'`).join(", ");
  return `(${uf}.shop_exit_station || ' ' || ${uf}.shop_exit_family) IN (${list})`;
}

/**
 * SQL over the united_fleet row aliased `uf`, of a tail no list names now:
 * a listing of it was taken back since its ferry, so the likely list
 * (getLikelyShopExits) keeps it off. Either the last listing went at or after
 * our first sighting of the ferry (listing_dropped_at), or the sheet listed
 * the jet within SHOP_EXIT_LISTING_SECS of the ferry, the window in which the
 * two speak of one fit, and no longer does. The ferry is then the evidence
 * someone already weighed and withdrew, not news. A later ferry is: it moves
 * the first sighting past the drop and the departure out of the listing's
 * window, and the plane may show again. The second test needs no stamp, so
 * it also covers a drop from before the stamp was kept.
 */
export function likelyTakenBackSql(uf: string): string {
  return `(COALESCE(${uf}.listing_dropped_at >= ${uf}.shop_exit_seen_at, 0)
          OR COALESCE(${listingNearExitSql(uf)}, 0))`;
}

/** SQL over the united_fleet row aliased `uf`: a tied stamp whose count stands at `now`. */
export function shopExitStandsSql(uf: string, now = SQL_NOW): string {
  return `(${shopExitTiedSql(uf)}
          AND ${uf}.shop_exit_withdrawn_at IS NULL
          AND ${shopExitEndSql(uf, now)} > ${now})`;
}

/**
 * SQL over the united_fleet row aliased `uf`: a tied stamp whose count stood
 * (both the sighting and the listing came before its end), has ended by
 * `now`, and was never met by a clean Starlink read of ours before that end.
 * The one test of "taken back": the uncounted list's correction and the
 * flight history's answer both ask it. Where our checks read Starlink on the
 * tail before the end, the exit may not be what counted it, nor what a later
 * negative takes back, and "had not read Starlink on it" would not hold.
 */
export function shopExitTakenBackSql(uf: string, now = SQL_NOW): string {
  const end = shopExitEndSql(uf, now);
  return `(${shopExitTiedSql(uf)}
          AND ${end} <= ${now}
          AND ${uf}.shop_exit_seen_at < ${end}
          AND ${uf}.sheet_listed_at < ${end}
          AND NOT EXISTS (
            SELECT 1 FROM starlink_verification_log _sxr
            WHERE _sxr.tail_number = ${uf}.tail_number AND _sxr.airline = ${uf}.airline
              AND ${UNITED_STARLINK_READ_WHERE}
              AND _sxr.checked_at < ${end}
          ))`;
}

/**
 * sheet_gid of a listing of our own (database/fit-line-listing.ts), written
 * when the sheet's fit note and our flight data tie a jet's ferry out of a
 * measured fit line (evidence 7) before the sheet lists it. The sheet's own
 * listing takes its place; until then it counts only through that exit.
 */
export const FIT_LINE_GID = "fit_line";

/**
 * SET clause: our own fit-line listing becomes a discovery listing once
 * `verdict` is Starlink. Our checks then found the jet on their own, which is
 * what a discovery listing says, and it is kept as one: a later mix of reads
 * that leaves them undecided (verified_wifi NULL) leaves a discovery listing
 * counted, where a fit-line listing in that state would count only on its
 * exit and be taken away after five days (database/fit-line-listing.ts).
 */
export function fitLineToDiscoverySql(verdict: string): string {
  return `sheet_gid = CASE
           WHEN ${verdict} IS 'Starlink' AND sheet_gid IS '${FIT_LINE_GID}' THEN 'discovery'
           ELSE sheet_gid END,
         sheet_type = CASE
           WHEN ${verdict} IS 'Starlink' AND sheet_gid IS '${FIT_LINE_GID}' THEN 'discovery'
           ELSE sheet_type END`;
}

/**
 * SQL: the listing aliased `sp` is our own fit-line listing, and our checks
 * have not settled Starlink on the jet: no listing of its own, so it counts
 * only as evidence 7 and never for good (lastingEquippedSql).
 */
export function fitLineUnconfirmedSql(sp: string): string {
  return `(${sp}.sheet_gid IS '${FIT_LINE_GID}' AND ${sp}.verified_wifi IS NOT 'Starlink')`;
}

/** SQL: the listing aliased `sp` is one a shop exit can count: United's, from the sheet or our own fit-line listing. */
function exitListingSql(sp: string): string {
  return `${sp}.airline IS 'UA'
      AND COALESCE(${sp}.sheet_gid, '') NOT IN ('discovery', 'type_deterministic')`;
}

/** SQL: the listing aliased `sp` has an exit stamp on its roster row meeting `test`. */
function shopExitStampSql(sp: string, test: string): string {
  return `(${exitListingSql(sp)}
      AND EXISTS (
        SELECT 1 FROM united_fleet _exit
        WHERE _exit.tail_number = ${sp}.TailNumber AND _exit.airline = ${sp}.airline
          AND ${test}
      ))`;
}

/**
 * SQL: the starlink_planes row aliased `sp` makes a shop-exit count (evidence
 * 7). `now` is a SQL unix-seconds expression; a test or replay pins it.
 * Never NULL: every condition sits inside the EXISTS.
 */
export function shopExitSql(sp: string, now = SQL_NOW): string {
  return shopExitStampSql(sp, shopExitStandsSql("_exit", now));
}

/**
 * SQL: the moment (unix seconds) from which the clock of every shop-exit count
 * stands, unless the sheet or united.com gives a good read before it:
 * SHOP_EXIT_UNREAD_SECS after the newest such read of either. It comes from
 * what source-health.ts keeps in `meta`, so a restart moves nothing. NULL,
 * and the clock runs, where neither has reported yet.
 */
export const SHOP_EXIT_STANDS_FROM_SQL = `(SELECT CAST(MAX(CASE WHEN json_valid(_read.value)
          THEN json_extract(_read.value, '$.lastSuccessAt') END) / 1000 AS INTEGER) + ${SHOP_EXIT_UNREAD_SECS}
        FROM meta _read
        WHERE _read.key IN (${SHOP_EXIT_CONFIRMED_BY.map((id) => `'UA:source_health.${id}'`).join(", ")}))`;

/** SQL: when the five days of the row aliased `uf` are over, if the clock does not stand now. */
const shopExitDueSql = (uf: string) =>
  `(${uf}.shop_exit_at + ${SHOP_EXIT_STANDS_SECS} + COALESCE(${uf}.shop_exit_stood_secs, 0))`;

/**
 * SQL over the united_fleet row aliased `uf`: its clock stands at `now`.
 * Neither source can be read, and the five days were not over when that began:
 * a count that has ended never comes back in a later silence. Never NULL.
 */
function shopExitClockStandsSql(uf: string, now: string): string {
  return `COALESCE(${now} > ${SHOP_EXIT_STANDS_FROM_SQL}
          AND ${shopExitDueSql(uf)} > ${SHOP_EXIT_STANDS_FROM_SQL}, 0)`;
}

/**
 * SQL: when the united_fleet row aliased `uf`'s shop-exit count ends, as far as
 * is known at `now`: five days after the ferry's departure, later by the time
 * in which neither source could be read (shop_exit_stood_secs, which
 * creditShopExitSilence adds to once a source answers), and at the latest
 * SHOP_EXIT_LONGEST_SECS after it. While the clock stands that latest day is
 * all we know. Sooner, when a lookup made before the ferry was due no longer
 * listed it.
 */
export function shopExitEndSql(uf: string, now = SQL_NOW): string {
  const longest = `${uf}.shop_exit_at + ${SHOP_EXIT_LONGEST_SECS}`;
  return `MIN(${longest}, COALESCE(${uf}.shop_exit_withdrawn_at, ${longest}),
          CASE WHEN ${shopExitClockStandsSql(uf, now)} THEN ${longest} ELSE ${shopExitDueSql(uf)} END)`;
}

/**
 * SQL SET and WHERE of an UPDATE of united_fleet: a source answers at `now`
 * after a silence, so each clock that stood keeps the time it stood, from
 * where the silence began or the ferry left.
 */
export function creditSilenceSql(now: string): string {
  return `SET shop_exit_stood_secs = COALESCE(shop_exit_stood_secs, 0)
            + MAX(0, ${now} - MAX(shop_exit_at, ${SHOP_EXIT_STANDS_FROM_SQL}))
          WHERE airline = 'UA' AND shop_exit_at IS NOT NULL
            AND ${shopExitClockStandsSql("united_fleet", now)}`;
}

/**
 * SQL: the listing aliased `sp` had a shop-exit count that was taken back
 * (shopExitTakenBackSql). Ask it of a listing no count includes
 * (listed-not-counted) to say so.
 */
export function shopExitEndedSql(sp: string, now = SQL_NOW): string {
  return shopExitStampSql(sp, shopExitTakenBackSql("_exit", now));
}

/**
 * SQL columns for the dated account of a listing counted on its shop exit
 * (database/shop-exit.ts shopExitTimelineOf), over the listing aliased `sp`:
 *
 * - `shop_exit_counted_at`: when the exit counted it, the later of the
 *   ferry's first sighting and the sheet's listing it ties to (the first,
 *   where both do), the two the count needs; or, where we wrote our own
 *   fit-line listing for that exit, its writing (countStartSql).
 *   NULL unless the exit is what counted it: a ferry that was withdrawn never
 *   left; a count that ended before it began never stood; a tail our checks
 *   had already read on Starlink, or had never read at all, was counted on
 *   other grounds (no read of another provider before it means the listing
 *   alone counted it, unless the listing was our own, which never counts
 *   alone). NULL too once the count is taken back
 *   (shopExitTakenBackSql, the one test the correction and the flight
 *   history ask): it keeps
 *   no "left the shop" line, even if a later read counts the tail again.
 * - `shop_exit_confirmed_at`: our first clean read of Starlink on the tail on
 *   united.com since that start, or NULL while there is none.
 *
 * Our checks' log is the source for both reads, so this asks united.com
 * nothing. The confirmation's join starts from the roster row (CROSS JOIN
 * keeps that order), so a tail with no exit reads no log rows. `now` is a
 * SQL unix-seconds expression; a test pins it.
 */
export function shopExitTimelineColumnsSql(sp: string, now = SQL_NOW): string {
  const x = "_sxt";
  const start = countStartSql(x);
  const readBefore = (where: string, before: string) => `EXISTS (
          SELECT 1 FROM starlink_verification_log _sxv
          WHERE _sxv.tail_number = ${x}.tail_number AND _sxv.airline = ${x}.airline
            AND ${where} AND _sxv.checked_at < ${before})`;
  return `(SELECT ${start} FROM united_fleet ${x}
      WHERE ${x}.tail_number = ${sp}.TailNumber AND ${x}.airline = ${sp}.airline
        AND ${exitListingSql(sp)} AND ${shopExitTiedSql(x)}
        AND ${x}.shop_exit_withdrawn_at IS NULL
        AND ${start} < ${shopExitEndSql(x, now)}
        AND NOT ${readBefore(UNITED_STARLINK_READ_WHERE, start)}
        AND (${fitListedForExitSql(x)} OR ${readBefore(UNITED_OTHER_READ_WHERE, start)})
        AND NOT ${shopExitTakenBackSql(x, now)}
    ) AS shop_exit_counted_at,
    (SELECT MIN(_sxc.checked_at)
      FROM united_fleet _sxs CROSS JOIN starlink_verification_log _sxc
      WHERE _sxs.tail_number = ${sp}.TailNumber AND _sxs.airline = ${sp}.airline
        AND _sxs.shop_exit_seen_at IS NOT NULL
        AND _sxc.tail_number = _sxs.tail_number AND _sxc.airline = _sxs.airline
        AND ${UNITED_STARLINK_READ_WHERE}
        AND _sxc.checked_at >= ${countStartSql("_sxs")}
    ) AS shop_exit_confirmed_at`;
}

/**
 * SQL over the united_fleet row aliased `uf`: our own fit-line listing was
 * written for the exit it carries (fit_listed_at, at or after the sighting),
 * whether that listing stands as ours or the sheet's has taken its place.
 */
function fitListedForExitSql(uf: string): string {
  return `COALESCE(${uf}.fit_listed_at >= ${uf}.shop_exit_seen_at, 0)`;
}

/**
 * SQL: when the exit on the united_fleet row aliased `uf` began to count a
 * listing: our own fit-line listing's writing, where one was made for this
 * exit (it came first: we write none while any listing names the jet);
 * otherwise the later of the ferry's first sighting and the sheet's listing
 * it ties to, or the sighting alone where the sheet's listing was never
 * stamped (a fit note ties it).
 */
function countStartSql(uf: string): string {
  return `CASE WHEN ${fitListedForExitSql(uf)} THEN ${uf}.fit_listed_at
            ELSE MAX(${uf}.shop_exit_seen_at, COALESCE(${listingNotedSql(uf)}, ${uf}.shop_exit_seen_at)) END`;
}

/**
 * The day a tail was found with Starlink (YYYY-MM-DD): its listing's
 * DateFound, the column the open tail file (/data/starlink-tails.csv)
 * publishes, so the install log, a plane's own page and the file give one
 * day. A plane counted on its shop exit keeps it too: the day we counted it
 * is its own fact ("Counted", in the fit line's clock), not its found day.
 * Null when the cell holds no date.
 */
export function foundDay(dateFound: string | null | undefined): string | null {
  const day = (dateFound ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

/** The two tiers an equipped tail is shown and counted in. */
export type EquippedTier = "verified" | "listed";

const READS_STARLINK = /^\s*starlink\s*$/i;

/**
 * The tier of an equipped tail, for every surface that splits the count:
 * /fleet's squares, the tail page's answer, /api/data's fleetStats and
 * /api/mismatches' counted_* keys. "verified" while a settled reading of ours
 * (verified_wifi) names Starlink on the tail, on a listing or on the roster:
 * the consensus clears a listing's verdict while its newest reads are mixed,
 * and the roster's own settled reading still stands then. "listed" otherwise,
 * a first-read count among them: one read settles nothing. Ask it only of a tail
 * the one definition counts; it says nothing about whether a tail is equipped.
 */
export function equippedTier(i: {
  /** A listing of the tail carries verified_wifi = 'Starlink' (listedVerifiedSql). */
  listedVerified: boolean;
  /** The roster's reading, united_fleet.verified_wifi. */
  fleetWifi: string | null | undefined;
}): EquippedTier {
  return i.listedVerified || READS_STARLINK.test(i.fleetWifi ?? "") ? "verified" : "listed";
}

/** The provider buckets an equipped tail renders in: "verified" and "listed". */
export function isStarlinkProvider(p: WifiProvider): boolean {
  return p === "starlink" || p === "starlink_listed";
}

/**
 * The assignment log's 1/0/null: any positive evidence is 1, any negative 0,
 * null when the tail is in neither table.
 */
export function starlinkFlag(e: TailEvidence): 1 | 0 | null {
  if (e === "unknown") return null;
  return e === "settled_negative" || e === "verified_other" || e === "in_mod" ? 0 : 1;
}

/** united_fleet status that a starlink_planes verified_wifi implies (null = unverified). */
export function fleetStatusFromWifi(verifiedWifi: string | null): StarlinkStatus {
  if (verifiedWifi === null) return "unknown";
  return verifiedWifi === "Starlink" ? "confirmed" : "negative";
}

// equippedSql's own alias for the settle probe, so it never collides with a
// caller's uf/united_fleet alias.
const NEG = "_neg";

/**
 * SQL over starlink_verification_log (unqualified columns): a clean Starlink
 * read of the tail on united.com.
 */
export const UNITED_STARLINK_READ_WHERE = `tail_confirmed = 1 AND has_starlink = 1
  AND source = 'united' AND error IS NULL`;

/** The same for a clean read of something other than Starlink on united.com. */
export const UNITED_OTHER_READ_WHERE = `tail_confirmed = 1 AND has_starlink = 0
  AND source = 'united' AND error IS NULL`;

/**
 * SQL: the sheet_mod_notes row aliased `n` still speaks for its tail on
 * `today` (a SQL date expression, UTC). An induction note's fit is still
 * ahead, so any Starlink read of ours ends it; a hangar note's doesn't.
 * getSheetModNotes reads notes through it, so the JS twin modNoteHolds sees
 * only notes that stand.
 */
export function modNoteStandsSql(n: string, today = "date('now')"): string {
  return `${n}.holds_until >= ${today}
        AND (${n}.induction = 0 OR NOT EXISTS (
          SELECT 1 FROM starlink_verification_log _slr
          WHERE _slr.tail_number = ${n}.tail_number AND _slr.airline = ${n}.airline
            AND ${UNITED_STARLINK_READ_WHERE}
        ))`;
}

/**
 * SQL: a hangar note holds for the tail (evidence 4's condition): the sheet is
 * sure it is a Starlink fit, and the note stands. date('now') is UTC, as
 * holds_until is.
 */
export function modHoldSql(tailExpr: string, airlineExpr: string): string {
  return `EXISTS (
      SELECT 1 FROM sheet_mod_notes _mod
      WHERE _mod.tail_number = ${tailExpr} AND _mod.airline = ${airlineExpr}
        AND _mod.unsure = 0 AND ${modNoteStandsSql("_mod")}
    )`;
}

/** SQL: the unobserved listing aliased `sp` doesn't count yet (evidence 4): a
 * hangar note, or the listing rule's own hold (database/listing-rule.ts). */
export function listingHeldSql(sp: string): string {
  return `(${sp}.listing_hold IS NOT NULL OR ${modHoldSql(`${sp}.TailNumber`, `${sp}.airline`)})`;
}

/**
 * SQL: the starlink_planes row aliased `sp` is equipped (evidence 3, 5 or 7).
 * Correlated on the tail, so it embeds anywhere `sp` is in scope. Never NULL:
 * `IS`, not `=`, so a held listing with no verdict reads 0, and NOT of it
 * (listed-not-counted.ts) puts that listing on the uncounted list.
 */
export function equippedSql(sp: string): string {
  return `(${lastingEquippedSql(sp)} OR ${shopExitSql(sp)})`;
}

/**
 * SQL: evidence 3 or 5, equipped on the listing and our reads alone: a count
 * that stands until a read or the sheet changes it. What the reading
 * schedule and the first-read rule ask (database.ts): a shop-exit count (7)
 * ends by the clock unless our reads catch up, so it must not slow them or
 * stand in for a count made on them.
 */
export function lastingEquippedSql(sp: string): string {
  return `((${sp}.verified_wifi IS 'Starlink'
      OR (${sp}.verified_wifi IS NULL AND NOT ${listingHeldSql(sp)}))
    AND NOT ${fitLineUnconfirmedSql(sp)}
    AND NOT EXISTS (
      SELECT 1 FROM united_fleet ${NEG}
      WHERE ${NEG}.tail_number = ${sp}.TailNumber AND ${NEG}.airline = ${sp}.airline
        AND ${NEG}.starlink_status = 'negative'
    ))`;
}

/** SQL: equipped and observed on Starlink (evidence 3), the "verified" tier. */
export function verifiedEquippedSql(sp: string): string {
  return `${sp}.verified_wifi = 'Starlink' AND ${lastingEquippedSql(sp)}`;
}

/** SQL: the tail in `tailExpr` has an equipped listing (under `airlineExpr`, when given). */
export function tailEquippedSql(tailExpr: string, airlineExpr?: string): string {
  return tailListingSql(tailExpr, airlineExpr, equippedSql);
}

/**
 * SQL: the tail has a listing counted for good (lastingEquippedSql), leaving
 * out a shop-exit count that ends by itself. For what orders our
 * checks, which a count that may be taken back must not move.
 */
export function lastingTailEquippedSql(tailExpr: string, airlineExpr?: string): string {
  return tailListingSql(tailExpr, airlineExpr, lastingEquippedSql);
}

function tailListingSql(
  tailExpr: string,
  airlineExpr: string | undefined,
  predicate: (sp: string) => string
): string {
  const scope = airlineExpr ? ` AND _eq.airline = ${airlineExpr}` : "";
  return `EXISTS (
    SELECT 1 FROM starlink_planes _eq
    WHERE _eq.TailNumber = ${tailExpr}${scope} AND ${predicate("_eq")}
  )`;
}

/**
 * SQL: a listing for the tail names Starlink — evidence tier "verified" rather
 * than "listed". A correlated EXISTS, not a join, because starlink_planes has
 * no uniqueness guarantee on (TailNumber, airline) and a roster row must not
 * be able to duplicate.
 */
export function listedVerifiedSql(tailExpr: string, airlineExpr: string): string {
  return `EXISTS (
    SELECT 1 FROM starlink_planes _lv
    WHERE _lv.TailNumber = ${tailExpr} AND _lv.airline = ${airlineExpr}
      AND _lv.verified_wifi = 'Starlink'
  )`;
}

/**
 * SQL twin of equippedTier(...) === "verified": a settled reading of ours
 * names Starlink on the tail, on a listing or on the roster.
 */
export function observedStarlinkSql(tailExpr: string, airlineExpr: string): string {
  return `(${listedVerifiedSql(tailExpr, airlineExpr)}
    OR EXISTS (
      SELECT 1 FROM united_fleet _obs
      WHERE _obs.tail_number = ${tailExpr} AND _obs.airline = ${airlineExpr}
        AND LOWER(TRIM(_obs.verified_wifi)) = 'starlink'
    ))`;
}

/**
 * SQL: the listing aliased `sp`, LEFT JOINed to its negative settle as `neg`
 * (settledNegativeJoin), is held back by a hangar note: evidence 4. Schedule
 * readers leave such a listing's rows out, like an unlisted tail's, since
 * they read every row with no verdict as listed.
 */
export function inModListingSql(sp: string, neg: string): string {
  return `(${sp}.verified_wifi IS NULL AND ${neg}.tail_number IS NULL
         AND ${listingHeldSql(sp)}
         AND NOT ${shopExitSql(sp)})`;
}

/**
 * SQL: the listing aliased `sp` (its negative settle LEFT JOINed as `neg`) is
 * one a schedule reader leaves out, as it leaves out an unlisted tail's rows:
 * held back by a hangar note (inModListingSql), or our own fit-line listing
 * while its exit no longer counts it (between the end of its count and the
 * reconcile that takes it away). Such readers read every row with no verdict
 * as listed, so either would otherwise answer "yes".
 */
export function heldBackListingSql(sp: string, neg: string): string {
  return `(${inModListingSql(sp, neg)} OR ${idleFitLineListingSql(sp)})`;
}

/**
 * SQL: the listing aliased `sp` is our own fit-line listing, unconfirmed, and
 * its exit no longer counts it: no listing at all, though its row stands
 * until the next reconcile (database/fit-line-listing.ts) takes it away.
 */
export function idleFitLineListingSql(sp: string): string {
  return `(${fitLineUnconfirmedSql(sp)} AND NOT ${shopExitSql(sp)})`;
}

/**
 * The shop-exit evidence columns of a schedule row over the listing aliased
 * `sp`: `shop_exit`, 1 while the count stands on the exit alone (evidence 7
 * and not 3 or 5), for rowEvidence and for the sentence a reader is shown,
 * and the exit's own facts for that sentence (database/shop-exit.ts). A
 * listing that counts for good never tells a reader the count may be taken
 * back.
 */
export function shopExitColumnsSql(sp: string): string {
  return `CASE WHEN ${shopExitOnlySql(sp)} THEN 1 ELSE 0 END AS shop_exit,
       ${shopExitFactColumnsSql(sp)}`;
}

/** SQL: the listing aliased `sp` counts on its shop exit alone: evidence 7, not 3 or 5. */
export function shopExitOnlySql(sp: string): string {
  return `(${shopExitSql(sp)} AND NOT ${lastingEquippedSql(sp)})`;
}

/** SQL: since when neither source could be read, while the clock of the row aliased `uf` stands for it. */
export function shopExitUnreadSinceSql(uf: string, now = SQL_NOW): string {
  return `CASE WHEN ${uf}.shop_exit_at IS NOT NULL AND ${shopExitClockStandsSql(uf, now)}
          THEN ${SHOP_EXIT_STANDS_FROM_SQL} - ${SHOP_EXIT_UNREAD_SECS} END`;
}

/**
 * The exit's own facts for the listing aliased `sp`, whether or not it
 * counts, and `shop_exit_fit_line`, 1 where the listing is our own fit-line
 * listing, so a reader is told the sheet's fit note counted it, not a listing.
 */
export function shopExitFactColumnsSql(sp: string): string {
  const fact = (expr: string) =>
    `(SELECT ${expr} FROM united_fleet _sxf
      WHERE _sxf.tail_number = ${sp}.TailNumber AND _sxf.airline = ${sp}.airline)`;
  const col = (c: string) => fact(`_sxf.${c}`);
  return `${col("shop_exit_at")} AS shop_exit_at, ${col("shop_exit_station")} AS shop_exit_station,
       ${col("shop_exit_to")} AS shop_exit_to, ${col("shop_exit_flight")} AS shop_exit_flight,
       ${fact(shopExitEndSql("_sxf"))} AS shop_exit_ends_at,
       ${fact(shopExitUnreadSinceSql("_sxf"))} AS shop_exit_unread_since,
       CASE WHEN ${sp}.sheet_gid IS '${FIT_LINE_GID}' THEN 1 ELSE 0 END AS shop_exit_fit_line`;
}

/**
 * LEFT JOIN of the negative settle, for readers that return evidence columns
 * (settled_negative, settled_wifi) rather than filter on them.
 */
export function settledNegativeJoin(alias: string, tailExpr: string, airlineExpr: string): string {
  return `LEFT JOIN united_fleet ${alias}
    ON ${alias}.tail_number = ${tailExpr} AND ${alias}.airline = ${airlineExpr}
      AND ${alias}.starlink_status = 'negative'`;
}

/**
 * JS twin for rows that carry the evidence columns (settled_negative, the
 * listing's verified_wifi) from an INNER JOIN on the listing, as
 * getFlightAssignments returns them. Departure slots LEFT JOIN the listing and
 * carry `equipped` itself.
 */
export function rowEvidence(r: {
  settled_negative: number;
  verified_wifi: string | null;
  in_mod?: number;
  /** shopExitOnlySql over the row's listing: it decides by itself, since a
   * schedule row leaves a held listing's in_mod out. */
  shop_exit?: number;
}): TailEvidence {
  if (r.shop_exit === 1) return "shop_exit";
  return tailEvidence({
    listed: { verified_wifi: r.verified_wifi },
    fleet: r.settled_negative ? { starlink_status: "negative" } : null,
    inMod: r.in_mod === 1,
  });
}

/** The provider that contradicts a non-equipped row, when anything names one. */
export function contradictingWifi(r: {
  settled_negative: number;
  settled_wifi: string | null;
  verified_wifi: string | null;
}): string | null {
  return r.settled_negative ? r.settled_wifi : r.verified_wifi;
}
