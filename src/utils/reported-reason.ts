/**
 * The words for a sheet-listed tail we don't count, one clause per reason
 * (database/sql/listed-not-counted.ts). None of them says the plane has
 * Starlink: each says what the sheet lists and what our check has or hasn't read.
 */

import { longDate, zonedDeparture } from "../components/ui/format";
import { firstReadTakenBackNote } from "../database/first-read";
import { LISTING_WAIT_SECS } from "../database/listing-rule";
import { shopExitTakenBackNote } from "../database/shop-exit";
import type { ReportedInstall, UnconfirmedListing } from "../types";

type Reported = Pick<
  ReportedInstall,
  "reason" | "observed_wifi" | "checks_since_listed" | "starlink_reads"
>;

/** verified_wifi 'None' means no Wi-Fi installed; it is never a provider name. */
export function wifiPhrase(raw: string | null): string {
  return !raw || /^none$/i.test(raw) ? "no Wi-Fi" : `${raw} Wi-Fi`;
}

/** Listings our own rule holds back (database/listing-rule.ts), whatever our checks say. */
const HELD_CLAUSE: Partial<Record<Reported["reason"], string>> = {
  new_listing: "the sheet has listed it for less than a day",
  workbook_mark: "the community progress sheet has it in the shop or awaiting verification",
  many_at_once:
    "the sheet added many aircraft within a day, and none of them counts until looked at",
};

/** After "Not confirmed: " or "the sheet lists it with Starlink; ". `who` is "our" or "this tracker's". */
export function reportedClause(r: Reported, who: "our" | "this tracker's" = "our"): string {
  const we = who === "our" ? "we have" : "this tracker has";
  const check = who === "our" ? "our check" : "this tracker's own check of the airline's site";
  const held = HELD_CLAUSE[r.reason];
  if (held) return held;
  switch (r.reason) {
    case "other_provider":
      return `${check} read ${r.observed_wifi}`;
    case "no_wifi":
      return r.starlink_reads === 0
        ? `${check} read no Wi-Fi, and has never read Starlink on it`
        : `${check} read no Wi-Fi, though ${r.starlink_reads === 1 ? "one" : r.starlink_reads} of ${who === "our" ? "our" : "its"} earlier checks read Starlink on it`;
    case "fit_pending":
      return "the sheet's own note says the install is under way or still to come";
    default:
      return r.checks_since_listed === 0
        ? `${we} not checked it since first seeing the listing`
        : `${who} reads since the listing have not settled on a reading`;
  }
}

/**
 * reportedClause for the /newly-equipped page, whose rows carry their times
 * (getReportedPanel). It is held to `now` where the shared words are only as
 * true as our newest read: our copy of the progress workbook can be older than
 * the listing it holds back, and a listing's first day ends before the sheet's
 * next read counts it.
 */
export function panelClause(
  r: Reported & Pick<ReportedInstall, "listed_at" | "workbook_read_at">,
  now: number
): string {
  if (r.reason === "workbook_mark" && r.workbook_read_at !== undefined) {
    const { date, time } = zonedDeparture(r.workbook_read_at ?? 0, null);
    const copy = r.workbook_read_at
      ? `our last copy of the community progress sheet, from ${date}, ${time}, still`
      : "an earlier copy of the community progress sheet";
    return `${copy} had it in the shop or awaiting verification`;
  }
  if (r.reason === "new_listing" && r.listed_at && now >= r.listed_at + LISTING_WAIT_SECS) {
    return "the sheet has listed it for a full day, and it counts once our next read still finds it there";
  }
  return reportedClause(r);
}

/** One reading by whatever spelling a table holds it in. */
const sameReading = (a: string, b: string) => wifiPhrase(a.trim()) === wifiPhrase(b.trim());

/** What the progress sheet says of a plane it has as fitted, on the plane's page and its flights. */
export const awaitingClause = (tail: string) =>
  `The community progress sheet lists ${tail} as fitted with Starlink, awaiting verification`;

/**
 * Why a flight on a plane its own page calls "Not confirmed" or "Not verified
 * yet" is no yes: what the sheet lists, and what our check of `site` read last,
 * with its day. One sentence for the flight's pages, its calendar event and the tools, on the
 * two facts the plane's page gives. Dated only where the newest check read
 * that system: a settled reading outlives a stray later one.
 */
export function unconfirmedNote(r: UnconfirmedListing, site = "united.com"): string {
  const listed = r.awaiting
    ? `${awaitingClause(r.TailNumber)}, but`
    : `The community fleet sheet lists ${r.TailNumber} with Starlink, but`;
  const wifi = r.observed_wifi ?? r.settled_wifi ?? r.last_read_wifi;
  if (!wifi || /^starlink$/i.test(wifi)) return `${listed} our own checks have not confirmed it.`;
  const day =
    r.last_read_at && r.last_read_wifi && sameReading(r.last_read_wifi, wifi)
      ? longDate(r.last_read_at)
      : null;
  return day
    ? `${listed} our last ${site} check of it, on ${day}, read ${wifiPhrase(wifi)}.`
    : `${listed} our own check of ${site} read ${wifiPhrase(wifi)}.`;
}

/**
 * The corrections a reported row carries for each count of it that was taken
 * back, a first read's and a shop exit's, each after a space; "" with none.
 */
export function takenBackSentences(
  r: Pick<
    ReportedInstall,
    "first_read_taken_back_at" | "first_read_taken_back_reason" | "shop_exit_taken_back"
  >,
  site?: string
): string {
  const firstRead = r.first_read_taken_back_at
    ? ` ${firstReadTakenBackNote(r.first_read_taken_back_at, r.first_read_taken_back_reason, site)}`
    : "";
  const exit = r.shop_exit_taken_back
    ? ` ${shopExitTakenBackNote(r.shop_exit_taken_back, site)}`
    : "";
  return firstRead + exit;
}
