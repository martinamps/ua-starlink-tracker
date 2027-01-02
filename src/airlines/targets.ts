/**
 * Publicly stated Starlink rollout targets, per airline, with sources.
 * The Install Rate Index measures observed pace against these — every target
 * must cite where the airline said it AND when it said it, so the page stays
 * quotable by press and a reader can tell current guidance from an old
 * statement.
 *
 * Sourcing rules, learned the hard way (the hub once published a "half the
 * fleet by end-2026" figure attributed to an Alaska URL that 404s, for a claim
 * that page never contained):
 *
 *  - One target, one source. Two claims sharing a generic newsroom link is
 *    indistinguishable from a claim with no source at all.
 *  - Only cite a document that has been read end-to-end and verified to
 *    contain the claim. Where the airline's own newsroom blocks automated
 *    reading, prefer its SEC filings: 8-K earnings exhibits carry the same
 *    sentences, are permanently archived, and are machine-verifiable.
 *  - No verifiable source, no target. An empty array is a deliberate,
 *    documented entry, not an oversight.
 *
 * Record<KnownAirlineCode, …> so a newly registered airline is a compile
 * error here until someone decides its target story.
 */

import { error as logError } from "../utils/logger";
import { ALASKA_FLEET_TARGET } from "./alaska-fleet-target";
import type { KnownAirlineCode } from "./registry";
import { airlineFigureFor } from "./rollout-facts";

export interface OwnResult {
  words: string;
  statedOn: string;
  source: { title: string; url: string };
}

export interface RolloutTargetDef {
  /** What the airline committed to, in its own terms. */
  label: string;
  /** Deadline the statement names (YYYY-MM-DD, end of the stated period). */
  deadline: string;
  /** The statement's own words for a deadline that is no year's end
   * ("mid-2028"), to follow "by". `deadline` is then our reading of them, and
   * the pages say so rather than name a day the airline never did. */
  deadlineSaid?: string;
  /** Absolute aircraft count, when the statement gives one. Only ever the
   * airline's own figure — never arithmetic of ours. */
  count?: number;
  /** The count in the statement's own words ("more than 880"), for a sentence
   * that sets our count beside it: "73 short of United's more than 880". */
  countWords?: string;
  /** Target as a share of the fleet this tracker counts (0–1), when the
   * statement is relative ("half the fleet", "all aircraft"). Resolved
   * against the live tracked total at render time. The resulting count is
   * OURS, not the airline's, and the page must label it as such. */
  fractionOfTracked?: number;
  /** Airline codes the fraction spans, when the statement covers more than the
   * tenant reading it — Alaska's "combined Alaska/Hawaiian fleet" is half of
   * AS+HA, and an AS-scoped reader alone would silently publish half of AS. */
  fractionSpans?: readonly KnownAirlineCode[];
  /** The fleet size the airline's own statement puts the fraction over, when
   * it differs from our roster. The fraction resolves against this, so the
   * target is the airline's share of the airline's denominator. */
  statedFleet?: { count: number; basis: string };
  /** Date the airline made THIS statement (YYYY-MM-DD). Rendered next to the
   * source: a target is only as current as the statement behind it, and a
   * reader has no way to tell a fresh commitment from a stale one otherwise. */
  statedOn: string;
  /** The statement's own words for the target, copied from `source`, for a
   * sentence that quotes the airline rather than restating its deadline:
   * `deadline` is the end of the stated period, which can say more than the
   * airline did ("by 2027" is not "by the end of 2027"). */
  statedWords?: string;
  source: { title: string; url: string };
  /** The airline's own count for the deadline's day, given once that day was
   * over ("more than 850 aircraft"). Every sentence on how the target came out
   * then gives it in front of our count (target-words.ts): ours alone would
   * leave "65 short" standing after the airline had said how it came out.
   * Never typed here: rolloutTargets() reads it from the timeline fact that
   * has `figureFor` (rollout-facts.ts). */
  ownResult?: OwnResult;
  /** What the airline has said of this target since its day, where it is no
   * count for the day itself ("now 51% of our fleet", said three weeks later),
   * which `ownResult` may not hold. Typed here. `words` finishes "Alaska said
   * on Jan 21, 2027 that …", copied or restated from `source`. The row gives
   * it in place of our "N to go". */
  saidSince?: OwnResult;
}

// United's own newsroom (united.com/…/announcements/cision-*) blocks automated
// fetching outright, so its content cannot be verified from here — and one
// undated link was standing for both targets below. The fleet-wide target uses
// the same sentence from United's 8-K earnings exhibit, archived on EDGAR. The
// year-end count comes from @united's own post, which revised the Q2 exhibit's
// "nearly 1,000" and serves its text without a login.
const UA_X_2026_10_03 = {
  title: "United Airlines (@united) on X",
  url: "https://x.com/united/status/2106516734148562984",
};
const UA_Q3_2026 = {
  title: "United Airlines Q3 2026 earnings release (SEC Form 8-K, Ex-99.1)",
  url: "https://www.sec.gov/Archives/edgar/data/100517/000010051726000184/ual_erx09302026xex991.htm",
};

const AS_Q1_2026 = {
  title: ALASKA_FLEET_TARGET.title,
  url: ALASKA_FLEET_TARGET.url,
};
// The half-by-end-2026 split is NOT in the Q1 release above, nor in
// the Q4 2025 earnings press release — it lives in Air Group's quarterly
// supplemental decks, which restate it each quarter against a current count.
const AS_Q2_2026_SUPPLEMENTAL = {
  title: "Alaska Air Group Q2 2026 supplemental information (SEC Form 8-K, Ex-99.2)",
  url: "https://www.sec.gov/Archives/edgar/data/766421/000076642126000036/alksupplemental2q26.htm",
};

// Southwest has also stated a target (300+ aircraft by end of 2026) but is
// not a tracked airline here — no observed install data exists to measure it
// against, so it deliberately has no entry until it becomes a tenant.
const ROLLOUT_TARGETS: Record<KnownAirlineCode, Omit<RolloutTargetDef, "ownResult">[]> = {
  UA: [
    {
      // "We'll have more than 880 aircraft equipped with Starlink by the end of
      // 2026" — revises the Q2 release's "nearly 1,000 expected by year end".
      label: "More than 880 aircraft equipped",
      deadline: "2026-12-31",
      count: 880,
      countWords: "more than 880",
      statedOn: "2026-10-03",
      source: UA_X_2026_10_03,
    },
    {
      // "… available fleet-wide by the end of 2027", first said in the Q1
      // release of April 21, 2026.
      label: "Entire fleet equipped",
      deadline: "2027-12-31",
      fractionOfTracked: 1,
      statedOn: "2026-10-20",
      source: UA_Q3_2026,
    },
  ],
  // Rollout complete since September 2024 — nothing left to project.
  HA: [],
  AS: [
    {
      // "1/3 of fleet (134 aircraft) now retrofitted with Starlink Wi-Fi, 50%
      // expected by YE" — Air Group fleet, i.e. Alaska + Horizon + Hawaiian.
      label: "About half the combined Alaska/Hawaiian fleet",
      deadline: "2026-12-31",
      fractionOfTracked: 0.5,
      // Alaska stated the share, not a count, and stated it over the merged
      // Alaska + Hawaiian fleet — so the denominator has to span both tenants.
      // Resolving 0.5 against the AS reader alone published "175 aircraft"
      // under Alaska's byline, a number Alaska never said.
      fractionSpans: ["AS", "HA"],
      // Its "1/3 = 134" puts that fleet at ~402, Hawaiian's 717s included;
      // our roster leaves them out. The 717s get no Wi-Fi, so our equipped
      // count is still the numerator, but the half is half of Alaska's fleet.
      statedFleet: { count: 402, basis: '"1/3 of fleet (134 aircraft)"' },
      statedOn: "2026-07-21",
      source: AS_Q2_2026_SUPPLEMENTAL,
    },
    {
      // Alaska's own words, typed once in alaska-fleet-target.ts.
      label: "Entire fleet equipped",
      deadline: ALASKA_FLEET_TARGET.deadline,
      fractionOfTracked: 1,
      statedOn: ALASKA_FLEET_TARGET.statedOn,
      statedWords: ALASKA_FLEET_TARGET.words,
      source: AS_Q1_2026,
    },
  ],
  // Qatar Airways has stated a 787 completion target, but its only public
  // source is a qatarairways.com press release that returns 403 to every
  // automated client — it cannot be read, so it cannot be cited, so there is
  // nothing here to publish. QR's /install-rate page is off for its own
  // reasons (bulk type-settled statuses, no dated install history), so this
  // costs no surface today. Restore it with a source someone has actually
  // read, and a statedOn date.
  QR: [],
  // No dated, fleet-count target from Air France beyond "the whole fleet in 2027".
  AF: [],
  // Answered by statement alone: no aircraft is counted, so no target can be
  // measured.
  EI: [],
  VS: [],
  SK: [],
  ZG: [],
};

/**
 * Targets for an airline. Returns [] for a code with no entry rather than
 * throwing: this runs from the footer nav on every page of every tenant, so a
 * throw here would 500 the whole site instead of degrading one page. The real
 * invariant — every registered airline has a decided entry — is a compile
 * error via Record<KnownAirlineCode, …> and is asserted in the tests; a
 * runtime miss is logged so it cannot pass silently. A stated count carries
 * the airline's own figure for its day from the date the airline gave it.
 */
export function rolloutTargets(code: string, nowMs: number = Date.now()): RolloutTargetDef[] {
  const targets = (ROLLOUT_TARGETS as Record<string, RolloutTargetDef[]>)[code];
  if (targets === undefined) {
    logError(`no rollout-target entry for airline ${code} — add one to ROLLOUT_TARGETS`);
    return [];
  }
  return targets.map((t) => {
    const said = airlineFigureFor(code, t.label, nowMs);
    if (!said?.figureFor) return t;
    const { label: title, url } = said.source;
    return {
      ...t,
      ownResult: { words: said.figureFor.words, statedOn: said.date, source: { title, url } },
    };
  });
}

/** Codes with a decided entry — the set the config tests assert over. */
export function airlinesWithTargetEntry(): string[] {
  return Object.keys(ROLLOUT_TARGETS);
}
