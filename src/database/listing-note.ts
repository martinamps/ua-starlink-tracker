/**
 * How a plane that counts on the community sheet's listing alone is told to a
 * reader (listing-rule.ts). Pure, so pages, tools and feeds share one wording.
 *
 * "Probably" is the word for every United plane we list and haven't verified:
 * one such a listing counts, and one counted on a first read or a fit-line
 * exit, whose own notes (first-read.ts, shop-exit.ts) say why.
 */

import { lastCheckClause } from "../airlines/united-checks";
import { longDate } from "../components/ui/format";

/** The count behind a "Probably" that rests on the listing alone. */
export interface ListingCount {
  tail: string;
  /** Unix seconds: since when the sheet has listed the plane, or null where we
   * hold no date for it. */
  listedAt: number | null;
}

/**
 * "The community fleet sheet has listed this aircraft with Starlink since
 * December 24, 2026. We haven't verified it on united.com yet."
 */
export function listingNote(listedAt: number | null, site = "united.com"): string {
  const listed = listedSentence(listedAt);
  const last = lastCheckClause(site);
  return last
    ? `${listed} We couldn't verify it: ${last}.`
    : `${listed} We haven't verified it on ${site} yet.`;
}

/** Its first sentence, for a page that says more of our own checks after it. */
export function listedSentence(listedAt: number | null, plane = "this aircraft"): string {
  const day = longDate(listedAt);
  return day
    ? `The community fleet sheet has listed ${plane} with Starlink since ${day}.`
    : `The community fleet sheet lists ${plane} with Starlink.`;
}

/**
 * listingNote for a plane on which our checks have read Starlink without
 * settling on it: its own page names those reads, so "we haven't verified it"
 * alone would seem to contradict that page. It promises no further check, so it
 * stays true if our checks of the site end.
 */
export function listingReadNote(
  listedAt: number | null,
  reads: number,
  site = "united.com"
): string {
  const said =
    reads === 1
      ? `One check of ours on ${site} has read Starlink on it, and it takes at least two before we call an aircraft verified.`
      : `${reads} checks of ours on ${site} read Starlink on it, but they have not settled it.`;
  return `${listedSentence(listedAt)} ${said}`;
}

/**
 * How often the sheet's new listings turned out right: of the planes it first
 * listed from `from` to `to` and still listed a day later, how many our checks
 * of united.com had read Starlink on by `checkedTo`. The one copy of these
 * figures, with the days they are from. A share from last winter says little
 * about the sheet of next summer, so no page shows it from `shownUntil` on;
 * replace the figures to show it again.
 */
export const LISTINGS_CHECKED = {
  from: "2026-12-14",
  to: "2026-12-24",
  checkedTo: "2026-12-25",
  listed: 31,
  verified: 20,
  shownUntil: "2027-03-01",
} as const;

/** The sentence with that share, or null once it is too old to show. */
export function listingsCheckedSentence(nowSec: number): string | null {
  const c = LISTINGS_CHECKED;
  if (nowSec >= Date.parse(`${c.shownUntil}T00:00:00Z`) / 1000) return null;
  return `Of the ${c.listed} aircraft the sheet newly listed from ${longDate(c.from)} to ${longDate(c.to)}, and still listed a day later, our checks had read Starlink on ${c.verified} by ${longDate(c.checkedTo)}.`;
}
