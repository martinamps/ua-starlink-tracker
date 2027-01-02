/**
 * Content-level rollout facts for the hub /airlines roster — every airline
 * with a Starlink program (or a notable non-Starlink choice), far beyond the
 * four we track at tail level. Accuracy-with-receipts is the positioning:
 * every fact carries the date it was true and the source that says so, and
 * pages render visible "as of" stamps. A claim without a date and source URL
 * does not belong in this file.
 *
 * The rule that keeps this honest: a fact may say only what the page at
 * `source.url` actually says. Citing a plausible article that happens not to
 * mention the sub-fleet, the count, or the negative you are publishing is the
 * failure mode this whole file exists to prevent — check the source, not your
 * memory of it. `summary` and `insteadOf` are held to the same standard: they
 * are the highest-traffic strings here (page sub-heading, meta and og
 * descriptions, /airlines index row, llms.txt roster line), so they may not
 * outrun the facts array, and a test pins that every number in them is one the
 * facts actually carry.
 *
 * Deliberately NOT AirlineConfig entries: these airlines have no tenant, no
 * reader scope, no jobs. Promoting one to tail-level tracking means adding it
 * to AIRLINE_DEFS and setting `trackedCode` here so the hub page picks up
 * live counts.
 */

import { createHash } from "node:crypto";
import { longDate } from "../components/ui/format";
import type { BodyClass } from "../types";
import { ALASKA_FLEET_TARGET } from "./alaska-fleet-target";
import { READ_FACT_ENTERED } from "./read-fact-entries";
import type { KnownAirlineCode } from "./registry";

export type RolloutFactsStatus =
  /** Announced program finished (per the airline's own stated scope). */
  | "complete"
  /** Equipped aircraft carrying passengers today, installs ongoing. */
  | "installing"
  /** Committed program, zero equipped aircraft flying yet. */
  | "announced"
  /** Trial aircraft only — no fleet commitment. */
  | "trial"
  /** No Starlink program; the page says what the airline runs instead. */
  | "not_starlink";

interface RolloutFactBase {
  /** The claim, written to stand alone. Say only what the cited page says:
   * a source that never mentions a sub-fleet cannot support a claim about it. */
  fact: string;
  /** `mirror` is a second, archived copy, for sources whose host turns some
   * clients away (airline newsrooms behind Cloudflare, wire pages that 403 a
   * bare fetch). A reader who hits that wall still has something to open,
   * which is the entire promise of this file — a citation nobody can read is
   * not a receipt. Only ever a snapshot confirmed to exist and return 200. */
  source: {
    label: string;
    url: string;
    mirror?: string;
    /** The page is another publisher's report of what the airline said (a
     * newspaper covering an announcement), not the airline's own page. A
     * figure taken from it is still the airline's, and its credit names both:
     * the airline's figure, as `label` reported it. */
    secondHand?: true;
    /** Whose page `url` is: the airline's own (its site, newsroom, or its
     * release as a wire service carries it), or another publisher's report.
     * Set by what the cited page is, never guessed from `label`. Where
     * `secondHand` is set this is "report". Kept apart from `secondHand`
     * because that flag also feeds the flight-check answers and the credit on
     * a published count, whose bytes are pinned; this one only words a source
     * line (free-terms.ts), and a fact that page cites must carry it. */
    by?: "airline" | "report";
  };
  /** Type-page slugs (/fleet/{slug}) this fact is shown on; "*" = every type
   * page of the airline. Absent = the fact stays on the airline pages only. */
  aircraftPages?: readonly string[];
  /** Per-type connected counts exactly as `fact` states them, keyed by type
   * slug. Where the airline publishes no per-tail status (Alaska), its own
   * dated figure is the best answer a type page has — 0 included, because
   * "none connected yet, per the airline" is a real answer, not missing data. */
  officialCounts?: Readonly<Record<string, number>>;
  /** How many of a type the airline counts in all, by slug, where `fact` states
   * it ("24 Boeing 737-9 MAX (56 pending)" is 80). A page says "N of its M"
   * with this M, never with our own list's. */
  officialTotals?: Readonly<Record<string, number>>;
  /** Slugs whose `officialCounts` figure `fact` states as the whole type
   * ("all 93 Embraer 175s"). A bare count has no denominator, so without this
   * a short roster would read the count as "every one". */
  officialAll?: readonly string[];
  /** The share of its charted aircraft that an airline's own tracker prints,
   * as a whole percent exactly as `fact` states it ("shows 40% of aircraft
   * equipped"). The chart's own figure, never one worked out here: /timeline
   * shows it beside the chart's date. */
  officialShare?: number;
  /** The airline's own fleet-wide count of aircraft with Starlink, exactly as
   * `fact` states it ("150 Starlink-equipped widebodies"). Where this site
   * only knows an airline by aircraft type, this dated figure is the one count
   * a ranking may print: a sum of fleet-list types is not a count of installs. */
  officialFleetCount?: number;
  /** Types `fact` states as wholly fitted, each with its count as stated ("all
   * 18 Airbus A321-200neo"), named as a sentence prints them. `officialCounts`
   * is keyed by type-page slug, and an airline known only by type has no type
   * pages. The hub adds these up for such an airline and prints the sum beside
   * its parts, credited to `by` ("per Alaska's installation tracker"): the
   * parts are the source's, the sum is this site's. */
  wholeTypes?: {
    by: string;
    types: ReadonlyArray<{ name: string; count: number }>;
  };
  /** In a group entry, the IATA codes of the brands this fact speaks for.
   * Absent = the whole group. A flight answer under one code picks only from
   * facts that speak for it, so a Cebu Pacific flight never quotes Frontier's
   * earnings call just because it is the group's newest word. */
  brands?: readonly string[];
  /** Verbatim excerpt of `fact` a type page renders instead of the whole
   * claim, for facts whose other clauses are about a different fleet. */
  pageText?: string;
  /** The fact is a goal the airline gave before the newest count held for
   * it (Emirates' January "150 by the end of 2026" beside its December
   * count). The airline page labels the row "Earlier target". Nothing here
   * says the goal was changed or dropped: no later fact restates it, which is
   * why it is not `superseded`. */
  earlierTarget?: true;
  /** A later fact replaces this one's figures (a revised target, a plan
   * overtaken by events). Airline and type pages drop it so two answers never
   * sit side by side; /timeline keeps the dated record. */
  superseded?: true;
  /** The later fact of the same airline that replaced this one: its date and
   * the words it opens with, which together name exactly one of its facts (a
   * test holds that). Set on every superseded fact, so /timeline can say which
   * entry took its place rather than just that one did. */
  replacedBy?: { asOf: string; opens: string };
  /** True and worth a row, but not where the airline's Starlink stands (a
   * court case, a count of its fleet, a country it doesn't work over): a
   * flight answer and a brand's line lead with the newest current fact, and
   * never with this. A flight answer prints the entry's `summary` too, so a
   * court case stays out of that as well. Its row on the airline's page never
   * folds under "Earlier". */
  sideNote?: true;
  /** The fact is about another service of the same release (live TV), named
   * on the airline page so its figures are not read as Starlink counts. */
  topic?: "Live TV";
  /** The count of its aircraft with Starlink that `fact` gives as the
   * airline's own, where it is the figure the airline's hub page sets apart
   * and /airlines repeats. Held to the facts' rule: it is a number `fact`
   * states and says no more than `fact` does; the date and the source shown
   * with it are the fact's. The page takes it from the newest current dated
   * fact that carries one (published-count.ts `statedLead`), so the count is
   * typed with the fact that states it and moves when that fact is replaced:
   * named apart on the entry, the figure went blank at every replacement
   * until someone named the new fact. Absent where the fact states no count
   * of the airline's, and where the count is a sum, a share or a figure of
   * this site's. Left out of `factHash`, as it was when the entry held it:
   * the fact's words are what a reader of the row sees. */
  statedCount?: StatedCount;
  /** The dates `fact` gives for things that were still ahead when it was
   * said ("70 by the end of October 2026 and more than 200 by the end of
   * 2026"), one entry a date. Once a date is over, every surface that prints
   * the fact prints after it what is held since (fact-goal.ts), by the clock:
   * the words of a goal stay the source's, and a typed sentence left alone
   * went on calling a passed date the future. A test holds that a current
   * fact whose words name such a date carries it here. */
  goals?: readonly FactGoal[];
}

export interface FactGoal {
  /** The stated count (airlines/targets.ts) this goal is, by airline and
   * label: once the airline gives its own figure for the day (`figureFor` on
   * its timeline), the note gives that, and `since` is no longer said. */
  count?: { code: KnownAirlineCode; target: string };
  /** The day after which the goal is behind us, YYYY-MM-DD: the last day its
   * own words cover or, where a fact of this entry reports it met sooner,
   * that day. Vague words are read late, so a goal is never called passed
   * while a fair reader would still count it running: "by the end of 2026",
   * "during 2026" and "later in 2026" run to December 31; "early" to April
   * 30 and "mid" to August 31 of the year; a quarter or half to its last day;
   * a season to its last day (spring June 20, summer September 22, fall
   * December 20), as outlook/published.ts reads one. */
  by: string;
  /** What this entry holds on the goal since, in this site's words: the
   * outcome another fact of the entry reports, or a count it holds. Absent,
   * the note says only that a date named has passed and that no later word
   * on it is held. Held to the summary's rule: every figure and date in it
   * is one the entry's other facts carry (a test holds that), so it has no
   * source link of its own. */
  since?: string;
}

/** A claim the source itself dates. */
interface DatedFact extends RolloutFactBase {
  /** Date the claim was true per the source — YYYY-MM-DD, or YYYY-MM when the
   * source supports only month precision. Never the page-render date. */
  asOf: string;
  accessed?: never;
}

/** A claim from an evergreen source that carries no date of its own (an
 * airline's own product page).
 *
 * How a re-read is recorded: a later read that finds the same words moves
 * `accessed` on, and that is the whole edit. The entry's date cannot follow,
 * because it is not read from `accessed`: the day a read fact's words entered
 * is kept in read-fact-entries.ts under the hash of those words. Re-reading a
 * page that never changed is not a content update, and stamping it as one is
 * exactly the dishonest-freshness signal this file exists to avoid. A new or
 * reworded read fact has a new hash and needs its own line there; until it has
 * one it dates nothing, and a test fails. */
interface CheckedFact extends RolloutFactBase {
  /** The day we last read the page and found it saying this. It dates the
   * fact's own "checked" line and nothing else. */
  accessed: string;
  asOf?: never;
}

export type RolloutFact = DatedFact | CheckedFact;

/** How a flyer can tell, on their own flight, whether it has the airline's
 * Starlink: what the airline's own page says to look for before or on board.
 * Held to the facts' rule: `text` says only what the page at `source.url`
 * says, in this site's words, with the page's own words in quotes. Dated like
 * a fact, by the source's own date or the day an undated page was read. Kept
 * out of `facts` because it is not a statement about the rollout: it dates no
 * entry and answers no flight lookup. */
export type FlyerCheck = {
  text: string;
  source: { label: string; url: string };
} & ({ asOf: string; accessed?: never } | { accessed: string; asOf?: never });

export interface AirlineFactsEntry {
  /** Canonical /airlines/{slug}. For tracked airlines this MUST equal
   * airlineSlug(cfg) so each airline keeps exactly one indexable URL. */
  slug: string;
  name: string;
  shortName: string;
  /** The name searchers use, where shortName is ambiguous or abbreviated
   * ("Turkish", "Air NZ"). Headlines use it over shortName. */
  titleName?: string;
  /** IATA code — used for slug-variant 301s, never as a canonical URL. */
  iata: string;
  /** Registry code when we track this airline at tail level; the detail page
   * then merges live DB stats with these dated facts. */
  trackedCode?: KnownAirlineCode;
  status: RolloutFactsStatus;
  statusLabel: string;
  /** One-liner for the /airlines index row. */
  summary: string;
  /** Question-form H1 override for pages that own a specific SERP
   * ("Does Delta Have Starlink?"). Derived from status when absent. */
  headline?: string;
  /** SERP title when the headline runs past 60 characters with no dash to cut
   * at. Same claim as the headline, fewer words. */
  title?: string;
  facts: RolloutFact[];
  /** not_starlink only. `chose` = the airline picked a different system, which
   * its own announcement confirms. `unannounced` = we have found no Starlink
   * announcement — an absence of evidence, not a verified negative. The two
   * get different headlines so silence is never published as a confirmed No. */
  negative?: "chose" | "unannounced";
  /** not_starlink only: what the airline chose or runs instead. */
  insteadOf?: string;
  /** announced only, where a fact here reports a trial aircraft flying
   * Starlink: the words that bound "we hold no report of an aircraft flying
   * with it" so it stays true beside that fact ("beyond the trial it began in
   * June 2025"). Absent, the clause stands unbounded. */
  trialAside?: string;
  /** Tracked airlines whose summary quotes the airline's own count beside the
   * page's count card: the summary's words for it, the fact it comes from (by
   * source URL), whose figure it is, and what it counts where that differs
   * from the card. The page joins the two numbers with these. `clause` is the
   * sentence of the summary that carries the count, for an entry whose airline
   * also keeps a chart: a stored chart newer than the fact takes its place
   * there (chart-fact.ts), and then there is no second number to join. */
  ownFigure?: {
    words: string;
    source: string;
    owner: string;
    counts?: string;
    clause?: string;
  };
  /** The older way to hold the airline's own count: on the entry, naming its
   * fact by that fact's date and the words it opens with. Still read, as if
   * the named fact carried the count, so an entry written this way keeps its
   * figure. A new count goes on its fact (RolloutFact.statedCount), where it
   * moves with the fact; this form shows nothing once its fact is replaced. */
  statedCount?: StatedCount & { fact: { asOf: string; opens: string } };
  /** Shown on this airline's page under its own heading, only where an
   * opened page of the airline says how. Absent, the page prints nothing. */
  flyerCheck?: FlyerCheck;
  /** Alternate slugs that 301 to the canonical one (constituent brands of a
   * group deal, common misspellings). Must not collide with any slug. */
  aliases?: string[];
  /** A group entry's other brands that sell flights under their own code,
   * keyed by that code. A lookup under one answers with the newest fact that
   * speaks for that brand (`brands`) or for the whole group, never with
   * another brand's, and with nothing where there is neither. */
  brandCodes?: Readonly<Record<string, GroupBrand>>;
  /** A group entry's own brand as its page's group panel names it, where
   * `shortName` is not that one brand's name, and the alias that redirects
   * here for it. `starts` as on GroupBrand. */
  ownBrand?: { name?: string; alias?: string; starts?: string };
  /** The clause of `summary` that restates the airline's own chart as the
   * newest typed chart fact gives it, word for word, or, where the summary
   * only cites the chart, the citation with that fact's date (Hawaiian).
   * Where a newer chart is stored, the hub's airline page and the
   * airline-status tool word this clause and that fact from the stored rows
   * instead (chart-fact.ts). */
  chartClause?: string;
  /** Brands that sell their flights under this entry's own code, so no flight
   * lookup tells them apart, and whose standing is not the entry's. */
  sharedCodeBrands?: readonly SharedCodeBrand[];
  /** false: no flight number under `iata` is answered from these facts.
   * Virgin Australia's Starlink is on the flights Qatar Airways flies for it,
   * answered in qatar-operated.ts; its own flights keep the bare refusal. */
  flightFacts?: false;
  /** installing only: Starlink is only on flights a partner airline operates
   * under this airline's numbers, on the partner's aircraft. Counted among
   * airlines flying Starlink, but staged "Partner-operated", never
   * "Installing": the airline itself installs nothing. */
  partnerOperated?: true;
}

export interface StatedCount {
  count: number;
  /** What the fact counts, as the page prints it after the number
   * ("Boeing 777s and A380s"). */
  counts: string;
  /** Where the fact calls the count every aircraft of that kind ("all 81
   * A320neo aircraft", "its entire fleet of eight"): how far "all" reaches. */
  whole?: string;
  /** Whose page the fact cites, set by what that page is: the airline's own,
   * or another publisher's report of what the airline said, which the credit
   * then names. Agrees with the fact's `source.by` wherever that is set. */
  by: "airline" | "report";
  /** Under an entry named for several airlines: whose aircraft the fact says
   * it counts, one brand's code or "group" for all of them together. Set only
   * where the fact itself says. Absent, /airlines prints no count under that
   * name: a reader takes a number beside two names as the two airlines'. */
  of?: string;
}

export interface GroupBrand {
  name: string;
  /** The alias of the entry that redirects here for this brand. The redirect
   * carries it as the page anchor of the brand's own line. */
  alias?: string;
  /** Where the brand's own standing is not the entry's: a brand no fact
   * reports flying is "announced" inside an entry that is installing. */
  standing?: { status: RolloutFactsStatus; statusLabel: string };
  /** The only words held for this brand are its group's, or a sister
   * airline's release that names it: it has announced nothing itself. A
   * flight answer then calls the plan its group's, not the airline's. */
  namedByGroup?: true;
  /** With `namedByGroup`, where the brand's newest fact is a report that
   * names no announcer: the source URL of the entry's fact in which the group
   * itself speaks. Its page's panel cites that fact beside "the plan is its
   * group's"; no flight answer reads it. */
  groupFact?: string;
  /** The panel pill of an announced brand whose own fact gives a start
   * ("From 2027"). Says no more than a fact that speaks for this brand alone:
   * a test holds that one such fact carries each year named here. Shown on
   * the page's panel only; no flight answer reads it. */
  starts?: string;
}

/** A brand with no code of its own (KLM Cityhopper flies under KL). Held to
 * the facts' rule: `line` says only what the entry's fact at `fact` (its
 * source URL) says, and that no fact held announces Starlink for the brand. */
export interface SharedCodeBrand {
  name: string;
  alias: string;
  /** The pill's words. Never a "no": silence is not the airline's refusal. */
  statusLabel: string;
  line: string;
  fact: string;
}

/** Korean Air's release of December 5, 2025 for the five Hanjin Group
 * airlines: the one page held in which the group itself says Air Busan and
 * Air Seoul are to get Starlink. */
const HANJIN_GROUP_RELEASE =
  "https://news.koreanair.com/%ed%95%9c%ec%a7%84%ea%b7%b8%eb%a3%b9-%ec%86%8c%ec%86%8d-5%ea%b0%9c-%ed%95%ad%ea%b3%b5%ec%82%ac-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%acstarlink-%eb%8f%84%ec%9e%85%ed%95%9c%eb%8b%a4/";

// Ordered roughly by how far along each program is; the index groups by
// status, so order only matters within a group.
export const AIRLINE_FACTS: AirlineFactsEntry[] = [
  // ── Tracked at tail level (registry airlines) ──────────────────────────────
  {
    slug: "united",
    aliases: ["united-airlines"],
    name: "United Airlines",
    shortName: "United",
    iata: "UA",
    trackedCode: "UA",
    status: "installing",
    statusLabel: "Installing",
    // The plan is dated and in the past tense, in the November 12 release's
    // words: a summary has no goal to hang a note on, so "United expects …
    // by the end of 2026" would have called that day the future for good.
    summary:
      "Starlink on more than 640 aircraft per United's October 20, 2026 results, and on more than half of its daily flights as of November 12, 2026; United then expected to have it on nearly 64% of daily flights by the end of 2026 and to complete installations by the end of 2027.",
    ownFigure: {
      words: "more than 640 aircraft",
      source:
        "https://www.prnewswire.com/news-releases/united-delivers-record-17-revenue-growth-in-q3-and-expects-record-q4-revenue-growth-underpinned-by-accelerating-customer-investments-302914552.html",
      owner: "United",
    },
    facts: [
      {
        fact: "Starlink is on 450 United mainline and United Express aircraft; the airline expects nearly 1,000 by the end of 2026 and says it remains on track to bring Starlink to the whole fleet by the end of 2027.",
        asOf: "2026-07-15",
        // The Oct 3 post cut "nearly 1,000" to "more than 880".
        superseded: true,
        replacedBy: {
          asOf: "2026-10-03",
          opens: "United says it will have more than 880 aircraft",
        },
        source: {
          label: "United Q2 2026 results (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-posts-q2-results-above-wall-street-expectations-and-raises-full-year-2026-adjusted-eps-guidance-despite-a-nearly-6-billion-increase-in-anticipated-fuel-costs-302826793.html",
        },
        aircraftPages: ["*"],
      },
      {
        // The whole-fleet-by-2027 clause lives on fact 1: it is in the Q2
        // release, not this one.
        fact: "United's first Starlink widebody entered transatlantic service in June 2026, the first of nearly 60 United widebody aircraft expected to have Starlink during 2026. United said in June 2026 that it expected its entire widebody fleet to have it by the following summer.",
        asOf: "2026-06-22",
        // The release, dated June 22, 2026, says "this year" and "by next
        // summer". The first is typed as its year, which the release's own
        // date prints. The second stays the release's, beside the month it
        // was said in: the release prints no 2027, and the citation check
        // holds a fact to the numbers its source prints. The second goal
        // reads it as the summer of 2027.
        goals: [
          {
            by: "2026-12-31",
            since:
              "We hold no statement from United of how many of its widebody aircraft had Starlink at the end of 2026.",
          },
          {
            by: "2027-09-22",
            since: "We hold no statement from United that its whole widebody fleet has Starlink.",
          },
        ],
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-accelerates-starlink-wi-fi-rollout-with-first-widebody-transatlantic-flight-302806746.html",
        },
        aircraftPages: ["777", "787", "767"],
      },
      {
        fact: "Starlink is now active on more than 560 United mainline and United Express aircraft, and United expects to complete Starlink installations before the end of 2027.",
        asOf: "2026-09-17",
        // The Oct 20 Q3 release's "more than 640 aircraft" counts the same thing.
        superseded: true,
        replacedBy: {
          asOf: "2026-10-20",
          opens: "United says Starlink is installed on more than 640",
        },
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-teams-up-with-dish-to-broadcast-professional-and-college-football-games-live-on-starlink-enabled-seatback-screens-302882330.html",
          by: "airline",
        },
      },
      {
        // The same release's live-TV figures, kept apart from its aircraft
        // count: a later count replaces that one, and nothing has replaced these.
        // Worded from the release's highlights (220 mainline, the same count the
        // /live-tv page gives), not its body's rounder "more than 200 airplanes".
        // Its "up to 700 flights a day" is left out: the October 9 release
        // below gives about 900.
        topic: "Live TV",
        fact: "United says live TV streaming on seatback screens is on board more than 220 mainline aircraft for customers in every class of service, with plans to reach 700 mainline planes in early 2027.",
        asOf: "2026-09-17",
        // The release's "early next year", typed with its year.
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-teams-up-with-dish-to-broadcast-professional-and-college-football-games-live-on-starlink-enabled-seatback-screens-302882330.html",
          by: "airline",
        },
      },
      {
        topic: "Live TV",
        fact: "United says it has added TBS to its live TV streaming from DISH, which is now available on about 900 flights a day.",
        asOf: "2026-10-09",
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-and-dish-add-playoff-baseball-to-the-live-streaming-lineup-on-airplanes-with-starlink-equipped-seatback-screens-302903749.html",
          by: "airline",
        },
      },
      {
        // Supersedes the "nearly 1,000 by year end" in the Q2 release (fact 1),
        // which stays as the dated record of the earlier goal.
        fact: "United says it will have more than 880 aircraft with Starlink by the end of 2026, and the whole fleet by the end of 2027.",
        pageText:
          "more than 880 aircraft with Starlink by the end of 2026, and the whole fleet by the end of 2027.",
        asOf: "2026-10-03",
        // What our own count came to on each day is said beside this fact by
        // the pages that hold one (target-words.ts); these say only what is
        // held from United, and never that a figure was missed.
        goals: [
          {
            by: "2026-12-31",
            count: { code: "UA", target: "More than 880 aircraft equipped" },
            since:
              "We hold no statement from United of how many aircraft had Starlink at the end of 2026.",
          },
          {
            by: "2027-12-31",
            since: "We hold no statement from United that its whole fleet has Starlink.",
          },
        ],
        source: {
          label: "@united on X",
          url: "https://x.com/united/status/2106516734148562984",
        },
        aircraftPages: ["*"],
      },
      {
        // United's own Q3 release. Its count is aircraft; the November release
        // below counts daily flights, a different measure, so neither replaces
        // the other.
        fact: "United says Starlink is installed on more than 640 aircraft and is available on about half of all United flights, including regional flights, with approximately three more aircraft equipped per day.",
        asOf: "2026-10-20",
        source: {
          label: "United Q3 2026 results (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-delivers-record-17-revenue-growth-in-q3-and-expects-record-q4-revenue-growth-underpinned-by-accelerating-customer-investments-302914552.html",
          by: "airline",
        },
        aircraftPages: ["*"],
      },
      {
        // The same release's goal for the summer, kept apart from its count: a
        // later count replaces that one, not this. "Availability is expected to
        // reach 61% by the end of 2026, 87% by June 1": the 61% is left out, as
        // the November release below raised it to nearly 64%. On the call the
        // next day United's chief executive gave it as a share of departures.
        fact: "United says it expects Starlink to be available on 87% of its flights by June 1, 2027.",
        asOf: "2026-10-20",
        goals: [
          {
            by: "2027-06-01",
            since:
              "We hold no statement from United of the share of its flights that had Starlink on June 1, 2027.",
          },
        ],
        source: {
          label: "United Q3 2026 results (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-delivers-record-17-revenue-growth-in-q3-and-expects-record-q4-revenue-growth-underpinned-by-accelerating-customer-investments-302914552.html",
          by: "airline",
        },
      },
      {
        fact: "United says Starlink is available on more than half of its daily flights as of November 12, 2026. It expects to have Starlink on nearly 64% of its daily flights by the end of 2026 and to complete installations by the end of 2027.",
        asOf: "2026-11-12",
        goals: [
          {
            by: "2026-12-31",
            since:
              "We hold no statement from United of the share of its daily flights that had Starlink at the end of 2026.",
          },
          {
            by: "2027-12-31",
            since: "We hold no statement from United that its whole fleet has Starlink.",
          },
        ],
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/more-than-half-of-uniteds-daily-flights-now-have-starlink-in-time-for-thanksgiving-travel-302937787.html",
          by: "airline",
        },
      },
      {
        // The report's reading of United's tracker, so not United's own words.
        fact: 'United\'s own Starlink tracker, updated November 9, 2026, listed its Airbus A319 and A320 fleets as "Coming soon", Air Data News reported.',
        asOf: "2026-11-12",
        source: {
          label: "Air Data News",
          url: "https://www.airdatanews.com/united-brings-starlink-to-more-than-half-its-flights-but-long-haul-fleet-still-lags/",
          by: "report",
        },
        aircraftPages: ["a319", "a320"],
      },
      {
        fact: "United plans to retire its Airbus A319s and A320s by 2030, its chief commercial officer said on an earnings call, as AirlineGeeks reported on October 21, 2025.",
        asOf: "2025-10-21",
        goals: [{ by: "2030-12-31" }],
        source: {
          label: "AirlineGeeks",
          url: "https://airlinegeeks.com/2025/10/21/united-plans-a319-a320-retirement/",
          by: "report",
        },
        aircraftPages: ["a319", "a320"],
      },
      {
        // The September 17 release's sentence on who the service is free for, kept apart so the terms carry their own date.
        fact: "United says Starlink is free for MileagePlus members in every class of service.",
        asOf: "2026-09-17",
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/united-teams-up-with-dish-to-broadcast-professional-and-college-football-games-live-on-starlink-enabled-seatback-screens-302882330.html",
          by: "airline",
        },
      },
      {
        // The CRJ450 release's sentence on the whole fleet, kept apart from
        // the new type's own. "Planes", not flights: the November release's
        // half is of daily flights.
        fact: "United says more than half of its planes have Starlink, and that it expects to complete installations by the end of 2027.",
        asOf: "2026-12-16",
        goals: [
          {
            by: "2027-12-31",
            since: "We hold no statement from United that its whole fleet has Starlink.",
          },
        ],
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/uniteds-most-premium-regional-jet-takes-flight-this-month-302969689.html",
          by: "airline",
        },
      },
      {
        // The first flight is the report's, which cites United and FlightAware;
        // the routes are the Dec 16 release's (type-conversions.ts).
        fact: "United's new CRJ450, a redesigned CRJ200 with Starlink Wi-Fi free for MileagePlus members, first carried passengers on Dec 18, 2026, from Chicago O'Hare to South Bend, TravelHost reported.",
        asOf: "2026-12-23",
        source: {
          label: "TravelHost (Yahoo Travel)",
          url: "https://travel.yahoo.com/flights/articles/united-launches-41-seat-chicago-013300677.html",
          by: "report",
        },
        aircraftPages: ["crj-200", "crj-450"],
      },
      {
        // The CRJ450 release (type-conversions.ts holds its routes and day).
        // It gives no count of aircraft, so neither does this.
        fact: "United said its new CRJ450, a redesigned CRJ200 with Starlink Wi-Fi free for MileagePlus members, would first fly from Chicago to South Bend and Fort Wayne, with more routes to be announced in 2027.",
        asOf: "2026-12-16",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/uniteds-most-premium-regional-jet-takes-flight-this-month-302969689.html",
          by: "airline",
        },
        aircraftPages: ["crj-200", "crj-450"],
      },
      {
        // The Coastliner release (announced-subfleets.ts holds its service
        // start). It names no aircraft, and no flight numbers.
        fact: "United said its new Coastliner, an Airbus A321 for flights between Newark/New York and Los Angeles or San Francisco, comes with fast, free Starlink Wi-Fi for all MileagePlus members. It said the Coastliner may be scheduled for a small number of initial flights in early January 2027 before it begins its full schedule on January 7, 2027, and that it expected seven Coastliners in its fleet at the start of 2027 and 50 by 2029.",
        asOf: "2026-12-17",
        goals: [
          {
            by: "2027-01-07",
            since: "We hold no statement from United that the Coastliner's full schedule began.",
          },
          {
            by: "2027-04-30",
            since:
              "We hold no statement from United of how many Coastliners it had at the start of 2027.",
          },
          {
            by: "2029-12-31",
            since: "We hold no statement from United of how many Coastliners it has.",
          },
        ],
        source: {
          label: "United press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/uniteds-new-and-exclusive-transcontinental-aircraft-takes-off-january-7-tickets-for-coastliner-on-sale-today-302971103.html",
          by: "airline",
        },
        aircraftPages: ["a321neo"],
      },
      {
        fact: "Air Canada Aeroplan members also get Starlink Wi-Fi free on United's Starlink aircraft, Prince of Travel reported on April 8, 2026: they add their Aeroplan number to the United booking before boarding, then sign in on board with their date of birth and confirmation code.",
        asOf: "2026-04-08",
        source: {
          label: "Prince of Travel",
          url: "https://princeoftravel.com/news/aeroplan-united-mileageplus-free-wifi/",
          by: "report",
        },
      },
    ],
  },
  {
    slug: "alaska",
    aliases: ["alaska-airlines"],
    name: "Alaska Airlines",
    shortName: "Alaska",
    iata: "AS",
    trackedCode: "AS",
    status: "installing",
    statusLabel: "Installing (regional done)",
    summary: `Over 170 aircraft across Alaska and Hawaiian had Starlink as of December 29, 2026, by Alaska's own count, including every Alaska regional aircraft and Hawaiian's long-haul fleet. On Alaska's December 1, 2026 tracker, 12 Boeing 737-8 MAX and 24 Boeing 737-9 MAX were connected and no 737-800, 737-900 or 787 yet. On ${longDate(ALASKA_FLEET_TARGET.statedOn)}, Alaska said of Starlink: "${ALASKA_FLEET_TARGET.words}". Free for Atmos Rewards members via T-Mobile.`,
    chartClause:
      "On Alaska's December 1, 2026 tracker, 12 Boeing 737-8 MAX and 24 Boeing 737-9 MAX were connected and no 737-800, 737-900 or 787 yet",
    ownFigure: {
      words: "over 170 aircraft across Alaska and Hawaiian",
      source:
        "https://news.alaskaair.com/company/2026-in-review-where-alaska-airlines-and-hawaiian-airlines-went-together",
      owner: "Alaska",
      counts: "Hawaiian's aircraft as well as Alaska's",
      clause:
        "Over 170 aircraft across Alaska and Hawaiian had Starlink as of December 29, 2026, by Alaska's own count, including every Alaska regional aircraft and Hawaiian's long-haul fleet.",
    },
    facts: [
      {
        // Counts Hawaiian's aircraft too, so it stays off the Alaska type
        // pages. It agrees with the December 1 chart, whose rows add up to 171.
        fact: "Alaska said in its review of 2026 that it had equipped over 170 aircraft across Alaska and Hawaiian with Starlink, complimentary for Atmos Rewards members thanks to T-Mobile.",
        asOf: "2026-12-29",
        source: {
          label: "Alaska Airlines newsroom — 2026 in review",
          url: "https://news.alaskaair.com/company/2026-in-review-where-alaska-airlines-and-hawaiian-airlines-went-together",
          by: "airline",
        },
      },
      {
        // Group-wide figure: the denominator spans Alaska, Hawaiian and Horizon,
        // so it stays off the Alaska type pages.
        fact: "Alaska Air Group has outfitted more than 40% of its fleet with Starlink Wi-Fi, with installations complete across the entire long-haul fleet operated by Hawaiian Airlines and the full Alaska Airlines regional fleet, executives said at the September 29, 2026 investor day.",
        asOf: "2026-09-29",
        superseded: true,
        replacedBy: {
          asOf: "2026-12-29",
          opens: "Alaska said in its review of 2026",
        },
        source: {
          label: "Aviation Week (Alaska Air Group investor day)",
          url: "https://aviationweek.com/air-transport/airlines-lessors/alaska-air-group-nears-halfway-point-starlink-installations",
        },
      },
      {
        // "All of its regional aircraft" is Alaska AIR GROUP's statement —
        // group regional is Horizon and SkyWest, not an Alaska-mainline subset.
        fact: "Starlink is available on approximately 150 aircraft across Alaska, Hawaiian, and Horizon: Alaska Air Group says all of its regional aircraft are now equipped, along with about 50 mainline jets. Alaska Airlines then expected its entire widebody fleet equipped by the fall of 2026.",
        asOf: "2026-06-25",
        goals: [
          {
            by: "2026-12-20",
            since:
              'That time has passed. In a report of October 7, 2026, Alaska said Starlink on its 787s would be completed "soon".',
          },
        ],
        source: {
          label: "AirlineGeeks",
          url: "https://airlinegeeks.com/2026/06/25/alaska-hawaiian-expand-starlink-wifi-to-around-150-aircraft/",
          by: "report",
        },
        // The ~150 and ~50-mainline figures span Alaska, Hawaiian and Horizon,
        // so an Alaska type page quotes only the widebody sentence.
        aircraftPages: ["787"],
        pageText:
          "Alaska Airlines then expected its entire widebody fleet equipped by the fall of 2026.",
      },
      {
        // The one word is the carrier's, as the report quotes it. It names no
        // date, so this fact has no goal.
        fact: 'Alaska\'s Boeing 787 Dreamliners were still without internet service, and the carrier said Starlink installations on them would be completed "soon", The Points Guy reported on October 7, 2026.',
        asOf: "2026-10-07",
        source: {
          label: "The Points Guy",
          url: "https://thepointsguy.com/news/alaska-airlines-new-asia-route-starlink-installations",
          by: "report",
        },
        aircraftPages: ["787"],
      },
      {
        fact: "Starlink Wi-Fi is free for Atmos Rewards members, sponsored by T-Mobile; there is no fee to join the loyalty program.",
        asOf: "2026-06-25",
        source: {
          label: "AirlineGeeks",
          url: "https://airlinegeeks.com/2026/06/25/alaska-hawaiian-expand-starlink-wifi-to-around-150-aircraft/",
          by: "report",
        },
      },
      {
        // Placed after the report's sentence above on purpose: the Alaska
        // type pages answer "is it free" with the first fact saying "is free
        // for", and this one words it the release's way, "complimentary".
        fact: "On Starlink-equipped Alaska Airlines and Hawaiian Airlines aircraft, inflight Wi-Fi is complimentary for Atmos Rewards members, thanks to T-Mobile, and joining Atmos Rewards is free. Alaska said that starting in June 2026 on select flights and on all flights by mid-July 2026, guests would need to be Atmos Rewards members to get online; guests under 18 are connected after entering their reservation details.",
        asOf: "2026-06-25",
        source: {
          label: "Alaska Airlines newsroom — Atmos Rewards free Wi-Fi",
          url: "https://news.alaskaair.com/guest-experience/atmos-rewards-members-unlock-free-inflight-wi-fi-on-alaska-hawaiian-airlines-thanks-to-t-mobile/",
          by: "airline",
        },
      },
      {
        fact: "Alaska said it would bring Starlink to its entire fleet, with all aircraft – regional, narrowbody and widebody – connected by 2027.",
        asOf: "2025-08-20",
        superseded: true,
        replacedBy: {
          asOf: ALASKA_FLEET_TARGET.statedOn,
          opens: "Alaska said of Starlink on its fleet",
        },
        source: {
          label: "Alaska Airlines newsroom — Starlink selection announcement",
          url: "https://news.alaskaair.com/guest-experience/alaska-airlines-to-launch-new-era-of-inflight-connectivity/",
          by: "airline",
        },
      },
      {
        // Alaska's own finish date, in its own words (alaska-fleet-target.ts).
        fact: `Alaska said of Starlink on its fleet: "${ALASKA_FLEET_TARGET.words}".`,
        asOf: ALASKA_FLEET_TARGET.statedOn,
        goals: [{ by: ALASKA_FLEET_TARGET.deadline }],
        source: {
          label: ALASKA_FLEET_TARGET.title,
          url: ALASKA_FLEET_TARGET.url,
          by: "airline",
        },
      },
      {
        // "Now live" is all the source says about the start; the old wording's
        // December 2025 date was read off the article's own dateline, and its
        // past-tense narration of 2026 outran a source published in 2025.
        // The 737/787 timing is the blog's own expectation ("we can
        // expect"), quoting no one at Alaska, so the words name it. Its
        // "complete by early 2027" is left out: a second finish date beside
        // Alaska's own (alaska-fleet-target.ts), and no one's at Alaska.
        fact: "Alaska's announced Starlink scope is its Boeing 787s, Boeing 737s, and Embraer E175s. In mid-December 2025 the service went live with the first four E175s flying, and One Mile at a Time then expected Starlink to debut on the 737s in early 2026 and the 787s later in 2026.",
        asOf: "2025-12-15",
        goals: [
          {
            by: "2026-04-30",
            since:
              "Alaska's tracker of December 1, 2026 listed 12 Boeing 737-8 MAX and 24 Boeing 737-9 MAX as connected.",
          },
          {
            by: "2026-12-31",
            // No count from the tracker here: the 787 page leads with the newest
            // stored one, and a count typed beside it is a month behind at the
            // next refresh.
            since:
              'In a report of October 7, 2026, Alaska said Starlink on its 787s would be completed "soon".',
          },
        ],
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/alaska-airlines-free-starlink-wi-fi/",
          by: "report",
        },
        aircraftPages: ["787"],
      },
      {
        // Alaska's own tracker, refreshed monthly — the dateline is the chart's
        // "last updated" stamp, so a later refresh means a new fact, not an edit.
        fact: "Alaska's Starlink installation tracker shows 38% of aircraft equipped: all 93 Embraer 175s, all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft, plus 12 Boeing 737-8 MAX with 8 more pending. No Boeing 737-800, 737-900, 737-9 MAX or Boeing 787 was connected yet.",
        asOf: "2026-09-25",
        officialShare: 38,
        source: {
          label: "Alaska Airlines newsroom — Starlink tracker",
          url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
        },
        aircraftPages: ["e175", "737-max-8", "737-max-9", "737-800", "737-900", "787"],
        officialCounts: {
          e175: 93,
          "737-max-8": 12,
          "737-max-9": 0,
          "737-800": 0,
          "737-900": 0,
          "787": 0,
        },
        officialAll: ["e175"],
        superseded: true,
        replacedBy: {
          asOf: "2026-10-26",
          opens: "Alaska's Starlink installation tracker shows 40%",
        },
      },
      {
        fact: "Alaska's Starlink installation tracker shows 40% of aircraft equipped: all 93 Embraer 175s, all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft, plus 12 Boeing 737-8 MAX (8 pending) and 4 Boeing 737-9 MAX (76 pending). No Boeing 737-800, 737-900 or Boeing 787 was connected yet.",
        asOf: "2026-10-26",
        officialShare: 40,
        source: {
          label: "Alaska Airlines newsroom — Starlink tracker",
          url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
        },
        aircraftPages: ["e175", "737-max-8", "737-max-9", "737-800", "737-900", "787"],
        officialCounts: {
          e175: 93,
          "737-max-8": 12,
          "737-max-9": 4,
          "737-800": 0,
          "737-900": 0,
          "787": 0,
        },
        officialAll: ["e175"],
        superseded: true,
        replacedBy: {
          asOf: "2026-12-01",
          opens: "Alaska's Starlink installation tracker shows 171",
        },
      },
      {
        // The December 1 chart, as the daily tracker job stored it and the
        // hub's Alaska page already words it (chart-fact.ts). The chart's
        // percentage is not stored, so the sum of its rows stands in.
        fact: "Alaska's Starlink installation tracker shows 171 of 379 aircraft equipped when its rows are added up: all 93 Embraer 175s, all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft, plus 12 Boeing 737-8 MAX (8 pending) and 24 Boeing 737-9 MAX (56 pending). No Boeing 737-800, 737-900 or Boeing 787 was connected yet.",
        asOf: "2026-12-01",
        source: {
          label: "Alaska Airlines newsroom — Starlink tracker",
          url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
        },
        aircraftPages: ["e175", "737-max-8", "737-max-9", "737-800", "737-900", "787"],
        officialCounts: {
          e175: 93,
          "737-max-8": 12,
          "737-max-9": 24,
          "737-800": 0,
          "737-900": 0,
          "787": 0,
        },
        officialTotals: { "737-max-8": 20, "737-max-9": 80 },
        officialAll: ["e175"],
      },
    ],
  },
  {
    slug: "hawaiian",
    aliases: ["hawaiian-airlines"],
    name: "Hawaiian Airlines",
    shortName: "Hawaiian",
    iata: "HA",
    trackedCode: "HA",
    status: "complete",
    statusLabel: "Complete (Airbus fleet)",
    chartClause: "Alaska's tracker, December 1, 2026",
    summary:
      "Every A330 and A321neo has Starlink (Alaska's tracker, December 1, 2026). The 717 interisland jets have no Wi-Fi. Alaska said on July 21, 2026 that 737-800s with Starlink would replace them. It was the first major U.S. carrier to debut Starlink, and its September 2024 release called it the first major airline to offer Starlink at no cost.",
    facts: [
      {
        fact: "Hawaiian completed Starlink installation across its 24 A330s, having become the first major U.S. carrier to debut Starlink in February 2024 on its A321neos. Per the same release, it was also the first major airline to offer travelers Starlink at no cost.",
        asOf: "2024-09-24",
        source: {
          label: "Hawaiian Airlines newsroom (Alaska Air Group)",
          url: "https://news.alaskaair.com/releases/hawaiian-airlines-now-offering-fast-and-free-starlink-wi-fi-across-entire-airbus-fleet/",
          by: "airline",
        },
      },
      {
        fact: "With the A321neos and A330-200s done, the Boeing 787-9 fleet is next in line for installation. Hawaiian's only other type is the Boeing 717, and the airline does not plan to offer connectivity on those aircraft, which fly short interisland routes.",
        asOf: "2025-08-20",
        // Hawaiian's 787s now fly for Alaska, so "next in line" no longer
        // describes this airline.
        superseded: true,
        replacedBy: {
          asOf: "2026-09-29",
          opens: "Alaska Air Group executives said at the September 29",
        },
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/hawaiian-airlines-free-starlink-wi-fi/",
        },
      },
      {
        // The report's Atmos Rewards sentence is about Alaska; of Hawaiian it
        // says only this, so the membership is not stated for Hawaiian here.
        fact: "Starlink Wi-Fi was already complimentary on connected Hawaiian flights, and Alaska and Hawaiian were to introduce an online portal for joining Atmos Rewards.",
        asOf: "2026-06-25",
        source: {
          label: "AirlineGeeks",
          url: "https://airlinegeeks.com/2026/06/25/alaska-hawaiian-expand-starlink-wifi-to-around-150-aircraft/",
          by: "report",
        },
      },
      {
        fact: "On Starlink-equipped Hawaiian Airlines aircraft, as on Alaska Airlines', inflight Wi-Fi is complimentary for Atmos Rewards members, thanks to T-Mobile, and joining Atmos Rewards is free. Alaska said that starting in June 2026 on select flights and on all flights by mid-July 2026, guests would need to be Atmos Rewards members to get online; guests under 18 are connected after entering their reservation details. Hawaiian aircraft flying to and from North America and on international routes have Starlink; Hawaiian's neighbor island flights have no Wi-Fi.",
        asOf: "2026-06-25",
        source: {
          label: "Alaska Airlines newsroom — Atmos Rewards free Wi-Fi",
          url: "https://news.alaskaair.com/guest-experience/atmos-rewards-members-unlock-free-inflight-wi-fi-on-alaska-hawaiian-airlines-thanks-to-t-mobile/",
          by: "airline",
        },
      },
      {
        fact: "Alaska Air Group executives said at the September 29, 2026 investor day that Starlink installations are complete across the entire long-haul fleet operated by Hawaiian Airlines.",
        asOf: "2026-09-29",
        source: {
          label: "Aviation Week (Alaska Air Group investor day)",
          url: "https://aviationweek.com/air-transport/airlines-lessors/alaska-air-group-nears-halfway-point-starlink-installations",
        },
      },
      {
        fact: "Alaska Airlines then expected its entire widebody fleet to be equipped with Starlink by the fall of 2026.",
        asOf: "2026-06-25",
        goals: [
          {
            by: "2026-12-20",
            since:
              "Alaska's tracker of December 1, 2026 listed all 24 Airbus A330 aircraft as connected. For the Boeing 787s, see Alaska Airlines.",
          },
        ],
        source: {
          label: "AirlineGeeks",
          url: "https://airlinegeeks.com/2026/06/25/alaska-hawaiian-expand-starlink-wifi-to-around-150-aircraft/",
          by: "report",
        },
      },
      {
        fact: "Alaska said Hawaiian-branded Boeing 737-800s with free Starlink Wi-Fi will replace Hawaiian's Boeing 717s on neighbor island flights, and that its goal is to begin the change in 2028.",
        asOf: "2026-07-21",
        goals: [{ by: "2028-12-31" }],
        source: {
          label: "Alaska Airlines press release (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/alaska-airlines-inc-selects-737-800s-to-strengthen-hawaiian-airlines-neighbor-island-service-enhancing-the-guest-experience-and-increasing-capacity-302831270.html",
          by: "airline",
        },
      },
      {
        // The chart's two Hawaiian rows: 18 and 24 connected, the pending
        // column reading "Update complete". It prints no Hawaiian total.
        fact: "Alaska's Starlink installation tracker lists all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft as connected, with the update complete on both types.",
        asOf: "2026-10-26",
        source: {
          label: "Alaska Airlines newsroom — Starlink tracker",
          url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
        },
        wholeTypes: {
          by: "Alaska's installation tracker",
          types: [
            { name: "A321neo", count: 18 },
            { name: "A330", count: 24 },
          ],
        },
        superseded: true,
        replacedBy: {
          asOf: "2026-12-01",
          opens: "Alaska's Starlink installation tracker still lists all 18",
        },
      },
      {
        // The December 1 chart, as the daily tracker job stored it and the
        // hub's Hawaiian page already printed it: the same two whole types.
        // Typed so the sum's readers that take no stored chart (the hub home
        // ranking, the airline-status tool) date the 42 from it too.
        fact: "Alaska's Starlink installation tracker still lists all 18 Airbus A321-200neo and all 24 Airbus A330 aircraft as connected.",
        asOf: "2026-12-01",
        source: {
          label: "Alaska Airlines newsroom — Starlink tracker",
          url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
        },
        wholeTypes: {
          by: "Alaska's installation tracker",
          types: [
            { name: "A321neo", count: 18 },
            { name: "A330", count: 24 },
          ],
        },
      },
    ],
  },
  {
    slug: "qatar",
    aliases: ["qatar-airways"],
    name: "Qatar Airways",
    shortName: "Qatar",
    iata: "QR",
    trackedCode: "QR",
    status: "installing",
    statusLabel: "Mostly done (widebodies)",
    summary:
      "170 Starlink widebodies as of November 2026, more than 95% of the planned widebody rollout, with up to 373 Starlink flights a day across 777s, 787s and A350s. As of August 27, 2026, Qatar had not confirmed whether its A330s and A380s will get it.",
    facts: [
      {
        fact: "Qatar Airways has equipped 170 widebody aircraft with Starlink, more than 95 percent of its planned widebody deployment, across the Boeing 777-300ER, 777-200LR, 787-8 and 787-9 and the Airbus A350-900 and A350-1000. It operates up to 373 Starlink-enabled flights a day, and more than 31 million passengers have used the free service since it launched on October 22, 2024.",
        asOf: "2026-11-16",
        statedCount: {
          count: 170,
          counts: "widebody aircraft",
          by: "report",
        },
        source: {
          label: "The Peninsula",
          url: "https://thepeninsulaqatar.com/article/17/11/2026/qatar-airways-starlink-benefits-over-31-million-passengers",
          secondHand: true,
        },
        officialFleetCount: 170,
      },
      {
        fact: "Qatar Airways reached 150 Starlink-equipped widebodies, including the world's first Starlink-equipped Boeing 787-9 and the completed 787-8 sub-fleet, and said it remained on track to finish the 787 rollout by the end of 2026. The 777 programme was completed in nine months and the A350 programme in eight.",
        asOf: "2026-08-21",
        superseded: true,
        replacedBy: {
          asOf: "2026-11-16",
          opens: "Qatar Airways has equipped 170 widebody aircraft",
        },
        source: {
          label: "Qatar Airways press release",
          url: "https://www.qatarairways.com/press-releases/en-WW/269475-qatar-airways-150-starlink-equipped-widebody-aircraft-now-include-world-s-first-starlink-equipped-boeing-787-9/",
        },
        officialFleetCount: 150,
      },
      {
        fact: "Starlink is deployed across the Boeing 777, Airbus A350, and Boeing 787-8 fleets. Qatar Airways has not confirmed whether its remaining widebodies, the Airbus A330s and A380s, will receive it. Complimentary Wi-Fi runs the whole journey via Privilege Club authentication or enrolment, though gate-to-gate access can be unavailable at some airports for local regulatory reasons.",
        asOf: "2026-08-27",
        source: {
          label: "Travel Tomorrow",
          url: "https://traveltomorrow.com/qatar-airways-reaches-150-starlink-equipped-planes-with-worlds-first-boeing-787-9/",
          by: "report",
        },
      },
      {
        fact: "All of Qatar Airways' Boeing 787s, the 787-8s and the 787-9s, have Starlink, One Mile at a Time reported on December 23, 2026. The article names no source, and we hold no word from Qatar that the 787-9s are finished.",
        asOf: "2026-12-23",
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/qatar-airways-free-starlink-wi-fi/",
          by: "report",
        },
      },
      {
        fact: "Qatar Airways' first A321LR has Starlink installed ahead of entering service, One Mile at a Time reported on December 23, 2026. The article names no source, and we hold no word on it from Qatar.",
        asOf: "2026-12-23",
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/qatar-airways-free-starlink-wi-fi/",
          by: "report",
        },
      },
      {
        fact: "Only Privilege Club members get Qatar Airways' free Starlink Wi-Fi for the entire flight, AwardWallet reported on August 6, 2026; other passengers get 45 minutes free. On flights to China, Hong Kong and Japan, it said, all passengers can use it without signing in.",
        asOf: "2026-08-06",
        source: {
          label: "AwardWallet",
          url: "https://awardwallet.com/airlines/qatar-airways-wifi/",
          by: "report",
        },
      },
    ],
  },

  // ── Installing (content-level) ─────────────────────────────────────────────
  {
    slug: "emirates",
    name: "Emirates",
    shortName: "Emirates",
    iata: "EK",
    status: "installing",
    statusLabel: "Installing",
    // It opens the page, so it is short. The plan keeps its month and the past
    // tense: a summary has no goal to hang a note on.
    summary:
      "Emirates had Starlink on 84 Boeing 777s and A380s on December 1, 2026. On July 2 it was 33 Boeing 777s and three A380s. In November 2025 it planned all 232 jets by mid-2027. Free in every cabin, no login.",
    facts: [
      {
        fact: "Emirates began Starlink installs on its Boeing 777s in November 2025, and said then that it would equip its entire in-service fleet of 232 Boeing 777s and A380s by mid-2027, at roughly 14 aircraft per month, with installation on the A380 fleet commencing in February 2026. Access is free in all cabins with no payment or Skywards login required.",
        asOf: "2025-11",
        goals: [
          {
            by: "2026-02-28",
            since:
              "The first Emirates A380 with Starlink returned to Dubai in the week of April 27, 2026.",
          },
          { by: "2027-08-31" },
        ],
        source: {
          label: "Emirates media centre",
          url: "https://www.emirates.com/media-centre/gaining-speed-at-40000-feet-emirates-set-to-operate-the-worlds-largest-starlink-enabled-international-wide-body-fleet-bringing-ultra-fast-connectivity-on-232-boeing-777-and-a380-aircraft/",
          by: "airline",
          mirror:
            "https://web.archive.org/web/20260210102756/https://www.emirates.com/media-centre/gaining-speed-at-40000-feet-emirates-set-to-operate-the-worlds-largest-starlink-enabled-international-wide-body-fleet-bringing-ultra-fast-connectivity-on-232-boeing-777-and-a380-aircraft/",
        },
      },
      {
        fact: "Emirates said on January 28, 2026, through its chief operations officer, that 150 aircraft would carry free Starlink Wi-Fi by the end of 2026; the rollout had then begun with the installation of Starlink on 10 Boeing 777s.",
        asOf: "2026-01-28",
        goals: [
          {
            by: "2026-12-31",
            since:
              "Emirates counted 84 Boeing 777 and Airbus A380 aircraft equipped as at December 1, 2026.",
          },
        ],
        earlierTarget: true,
        source: {
          label: "Gulf News",
          url: "https://gulfnews.com/business/aviation/dubais-emirates-to-offer-free-starlink-wi-fi-on-150-aircraft-by-end-of-2026-1.500423320",
        },
      },
      {
        // Emirates' own release, as Dubai Media Office carries it. The one
        // count by type the airline's releases held here give with a date.
        fact: "The first Emirates A380 with Starlink returned to Dubai in the week of April 27, 2026, after installation and certification in Newquay, UK, with 25 Boeing 777-300ER aircraft already equipped. Emirates said more A380s were scheduled for installation throughout 2026, and that installations would soon begin at its engineering facilities in Dubai.",
        asOf: "2026-04-27",
        source: {
          label: "Emirates (release on Dubai Media Office)",
          url: "https://mediaoffice.ae/en/news/2026/april/27-04/emirates-iconic-a380-returns-to-dubai",
          by: "airline",
        },
        superseded: true,
        replacedBy: {
          asOf: "2026-07-02",
          opens: "Emirates said on July 2, 2026, that Starlink was on 33 Boeing 777s",
        },
      },
      {
        // Emirates' own release. Current beside the December count because it
        // is the newest split by type: no later source here gives one.
        fact: "Emirates said on July 2, 2026, that Starlink was on 33 Boeing 777s and three Airbus A380s, with more than 60 Starlink-equipped Emirates flights taking off every day, as customers passed one million connections.",
        asOf: "2026-07-02",
        source: {
          label: "Emirates media centre",
          url: "https://www.emirates.com/media-centre/one-million-connections-and-counting-emirates-customers-embrace-starlink-wi-fi/",
          by: "airline",
          mirror:
            "https://web.archive.org/web/20260709082447/https://www.emirates.com/media-centre/one-million-connections-and-counting-emirates-customers-embrace-starlink-wi-fi/",
        },
      },
      {
        // Arabian Business carried this first but 403s every automated client;
        // this is the same Arabian Travel Market remark on a readable page.
        fact: "Emirates is rolling out Starlink across its fleet at a pace of 14 aircraft per month, with 53 aircraft now connected as the airline works toward covering 232 aircraft in total, according to Deputy President and Chief Commercial Officer Adnan Kazim.",
        asOf: "2026-09-16",
        source: {
          label: "Focus (Hi Dubai)",
          url: "https://focus.hidubai.com/emirates-expands-starlink-connectivity-and-network-capacity-ahead-of-winter-season/",
        },
        superseded: true,
        replacedBy: {
          asOf: "2026-10-26",
          opens: "In October 2026, Emirates had Starlink on 65 aircraft",
        },
      },
      {
        fact: "In October 2026, Emirates had Starlink on 65 aircraft, Deputy President and Chief Commercial Officer Adnan Kazim told CNBC Arabia. The plan then was to add it to between 10 and 12 aircraft a month.",
        asOf: "2026-10-26",
        source: {
          label: "Gulf News",
          url: "https://gulfnews.com/business/aviation/emirates-equips-65-aircraft-with-starlink-plans-to-add-1012-more-each-month-1.500724643",
        },
      },
      {
        // The Emirates Group's half-year results, on the wire Emirates posts
        // to. Dated by the release: its count is as of 30 September, more than
        // a month before the dateline.
        fact: "Emirates' Starlink-installed fleet stood at 57 aircraft as of September 30, 2026, after 36 more aircraft were equipped in the first six months of its financial year, the Emirates Group said in its half-year results.",
        asOf: "2026-11-05",
        source: {
          label: "Emirates Group (half-year results, distributed by APO Group)",
          url: "https://emirates.africa-newsroom.com/press/emirates-group-announces-halfyear-profit-for-202627-despite-full-sixmonth-impact-of-regional-conflict-and-high-fuel-costs?lang=en",
          by: "airline",
        },
        superseded: true,
        replacedBy: { asOf: "2026-12-01", opens: "As at December 1, 2026, 84 Boeing 777" },
      },
      {
        // Emirates' own 19 November release, on the wire it posts to; its
        // media centre answers 503 to every automated client. Gulf News, cited
        // here before, carried the same line.
        fact: "Starlink Wi-Fi is now on 74 Emirates aircraft and is free for customers in all cabins, on personal devices and seatback screens at the same time.",
        asOf: "2026-11-19",
        source: {
          label: "Emirates (release distributed by APO Group)",
          url: "https://emirates.africa-newsroom.com/press/emirates-tops-times-inaugural-worlds-best-airlines-2027-rankings?lang=en",
          by: "airline",
        },
        superseded: true,
        replacedBy: { asOf: "2026-12-01", opens: "As at December 1, 2026, 84 Boeing 777" },
      },
      {
        // The release names both types and gives one figure for the two.
        fact: "As at December 1, 2026, 84 Boeing 777 and Airbus A380 aircraft at Emirates have been equipped with Starlink, with more aircraft being upgraded every week, Emirates said, giving no split between the two types. The Wi-Fi is complimentary across all cabin classes.",
        asOf: "2026-12-01",
        // The December release gives one figure for both types and no fleet total
        // beside it, so the count stands alone: the 232 is a year-old release's.
        statedCount: {
          count: 84,
          counts: "Boeing 777s and A380s",
          by: "airline",
        },
        source: {
          label: "Emirates (release distributed by APO Group)",
          url: "https://emirates.africa-newsroom.com/press/emirates-crowned-worlds-best-for-inflight-entertainment-and-groundbreaking-connectivity-innovation?lang=en",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "lufthansa",
    name: "Lufthansa Group",
    shortName: "Lufthansa",
    iata: "LH",
    status: "installing",
    statusLabel: "First aircraft flying",
    // A handful of aircraft out of ~850 is a Yes only in the narrowest sense;
    // the derived "Yes — Rollout Under Way" would imply a fleet you can plan around.
    headline: "Does Lufthansa Have Starlink? Just Started — First Aircraft Flying",
    summary:
      "Lufthansa flew its first Starlink flight on August 19, 2026 (A320neo D-AINM, Frankfurt–Rome), and said then that it planned a group-wide rollout to some 850 aircraft by 2029. First aircraft followed at Austrian (A320neo OE-LXF) in September 2026, SWISS (A320neo HB-JDM) on September 28, 2026 and Brussels Airlines (A320neo OO-SBA) on November 9, 2026. Long-haul service started December 3, 2026 on Lufthansa A350-1000 D-AIFA; on December 17, 2026, Lufthansa Group said it expected more than 20 long-haul A350 and A330 aircraft in the first half of 2027, around 50 and more than a third of its roughly 850-aircraft fleet by the end of 2027, and A380 and 747-8 installs starting in the second half of 2027.",
    aliases: [
      "austrian",
      "swiss",
      "brussels-airlines",
      "ita-airways",
      "eurowings",
      "edelweiss",
      "discover-airlines",
      "air-dolomiti",
      "lufthansa-city-airlines",
    ],
    // The last six are named once by the group, in its August 10, 2026
    // release, as preparing to roll Starlink out; no page read reports an
    // aircraft of theirs flying with it, so each stands as announced. Eurowings
    // has since spoken for itself, so its plan isn't called the group's. Each
    // code is the brand's own: flights another airline flies for one of them
    // under that code get the same airline-wide line, never a flight answer.
    brandCodes: {
      LX: { name: "SWISS", alias: "swiss" },
      OS: { name: "Austrian Airlines", alias: "austrian" },
      SN: { name: "Brussels Airlines", alias: "brussels-airlines" },
      AZ: {
        name: "ITA Airways",
        alias: "ita-airways",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
      EW: {
        name: "Eurowings",
        alias: "eurowings",
        standing: { status: "announced", statusLabel: "Announced" },
      },
      WK: {
        name: "Edelweiss",
        alias: "edelweiss",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
      "4Y": {
        name: "Discover Airlines",
        alias: "discover-airlines",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
      EN: {
        name: "Air Dolomiti",
        alias: "air-dolomiti",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
      VL: {
        name: "Lufthansa City Airlines",
        alias: "lufthansa-city-airlines",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
    },
    facts: [
      {
        fact: "Lufthansa Group said on December 17, 2026 that it expected more than 20 long-haul Airbus A350 and A330 aircraft across Lufthansa, Edelweiss, Brussels Airlines and Discover Airlines to have Starlink in the first half of 2027 (including up to six A330s at Brussels Airlines and Discover Airlines, with SWISS A330s and ITA Airways A350s to follow). By the end of 2027, it said it expected around 50 A350 and A330 aircraft equipped, A380 and 747-8 installs starting in the second half of 2027, and more than one-third of its roughly 850-aircraft fleet connected, free for Miles & More members and Travel ID users.",
        asOf: "2026-12-17",
        goals: [{ by: "2027-06-30" }, { by: "2027-12-31" }],
        // The newest word on Edelweiss, Discover and ITA too. Brussels
        // Airlines has its own, with its count of aircraft.
        brands: ["LH", "WK", "4Y", "AZ"],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/lufthansa-group-wi-fi-powered-by-starlink-takes-off-on-long-haul-flights/",
          by: "airline",
        },
      },
      {
        // In German: "Es ist geplant, dass die Umrüstung der Eurowings-Flotte
        // Ende 2027 startet, beginnend mit der neo-Flotte".
        fact: "A Eurowings spokesperson told echo24, in a report of November 6, 2026, that fitting Starlink to the Eurowings fleet was planned to start at the end of 2027, beginning with its Airbus neo aircraft.",
        asOf: "2026-11-06",
        goals: [{ by: "2027-12-31" }],
        brands: ["EW"],
        source: {
          label: "echo24 (in German)",
          url: "https://www.echo24.de/verbraucher/ultraschnelles-internet-eurowings-verraet-wann-technik-zum-einsatz-kommt-stabile-verbindung-starlink-94577437.html",
          by: "report",
        },
      },
      {
        // Internal letter, not a company announcement; Lufthansa declined to add
        // anything. It doesn't say how access will be charged, so neither do we.
        fact: "An internal Lufthansa Airlines board letter reported on November 20, 2026 says ten more aircraft a month are to get Starlink, and that the airline wants to earn revenue from Wi-Fi access. The letter doesn't say how; the report says access was planned to be free for status customers and Travel ID users.",
        asOf: "2026-11-20",
        brands: ["LH"],
        source: {
          label: "airliners.de",
          url: "https://www.airliners.de/lufthansa-starlink-einbau-flugzeuge-monat-beschleunigen/91635",
          by: "report",
        },
      },
      {
        fact: "Brussels Airlines' first Starlink aircraft, A320neo OO-SBA, flew its first commercial flight with Wi-Fi on November 9, 2026 (SN2257 Brussels–Copenhagen). Brussels Airlines plans to have 15 aircraft equipped by the first half of 2027, free in all booking classes for passengers with a Travel ID or Miles & More account.",
        asOf: "2026-11-09",
        // "By the first half of 2027".
        goals: [{ by: "2027-06-30" }],
        brands: ["SN"],
        source: {
          label: "Brussels Airlines press release",
          url: "https://press.brusselsairlines.com/free-starlink-high-speed-wi-fi-takes-off-with-brussels-airlines",
          by: "airline",
        },
      },
      {
        // The release doesn't say the Wi-Fi was switched on for passengers on
        // these flights, only that the aircraft that flew them features it.
        fact: "Lufthansa said on December 4, 2026 that its Airbus A350-1000 D-AIFA had flown its inaugural scheduled passenger flight, Munich to Tokyo, and the day after flew the first A350-1000 service from Tokyo Haneda to Munich, as LH715. The release says the aircraft features Lufthansa Group Wi-Fi powered by Starlink.",
        asOf: "2026-12-04",
        brands: ["LH"],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/lufthansas-flagship-airbus-a350-1000-makes-its-debut-in-japan/",
          by: "airline",
        },
      },
      {
        fact: "Lufthansa said on November 11, 2026 that its first Airbus A350-1000, D-AIFA, would be the group's first long-haul aircraft with Starlink Wi-Fi, from its first scheduled flight, Munich to Tokyo Haneda, on December 3, 2026.",
        asOf: "2026-11-11",
        goals: [
          {
            by: "2026-12-03",
            since:
              "Lufthansa said on December 4, 2026 that D-AIFA had flown its inaugural scheduled passenger flight, Munich to Tokyo, the day before.",
          },
        ],
        brands: ["LH"],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/lufthansas-first-airbus-a350-1000-welcome-to-munich/",
        },
      },
      {
        fact: "Lufthansa operated its first Starlink flight on August 19, 2026 (A320neo D-AINM on LH234 Frankfurt–Rome), with up to ten more A320-family aircraft then planned for 2026 and a group-wide rollout to some 850 aircraft by 2029. Access is free for Miles & More members and Travel ID users.",
        asOf: "2026-08-19",
        goals: [
          {
            by: "2026-12-31",
            // Dated, not "the newest word": Lufthansa's own December 4 release
            // came after the letter (it speaks of D-AIFA, not of the pace).
            since:
              "An internal Lufthansa Airlines board letter, reported on November 20, 2026, said ten more aircraft a month were to get Starlink.",
          },
          { by: "2029-12-31" },
        ],
        brands: ["LH"],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/lufthansa-takes-off-with-starlink-high-speed-internet-for-the-first-time/",
          by: "airline",
        },
      },
      {
        // The same release as Lufthansa's first flight, said apart for
        // Lufthansa City Airlines: the only dated plan that names it. The
        // release gives one figure for the two airlines together.
        fact: "Lufthansa said on August 19, 2026 that up to ten more A320-family aircraft operated by Lufthansa and Lufthansa City Airlines were scheduled to receive Starlink before the end of 2026. The release gives no figure for Lufthansa City Airlines alone and names none of its aircraft.",
        asOf: "2026-08-19",
        goals: [{ by: "2026-12-31" }],
        brands: ["VL"],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/lufthansa-takes-off-with-starlink-high-speed-internet-for-the-first-time/",
          by: "airline",
        },
      },
      {
        // The one release that names these six. It says they are preparing,
        // and nothing more of any of them: "In addition to Lufthansa, the
        // other Group airlines SWISS, Austrian Airlines, Brussels Airlines,
        // ITA Airways, Edelweiss, Discover Airlines, Air Dolomiti, Lufthansa
        // City Airlines, and Eurowings are currently preparing to roll out
        // the new technology."
        fact: "Lufthansa Group said ITA Airways, Edelweiss, Discover Airlines, Air Dolomiti, Lufthansa City Airlines and Eurowings were preparing to roll out Lufthansa Group Wi-Fi powered by Starlink, as were SWISS, Austrian Airlines and Brussels Airlines, and that all of the group's approximately 850 aircraft would have it by 2029. The release names no aircraft and no start date for any of those six.",
        asOf: "2026-08-10",
        goals: [{ by: "2029-12-31" }],
        brands: ["AZ", "WK", "4Y", "EN", "VL", "EW"],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/lufthansa-group-launches-free-high-speed-internet-from-starlink/",
          by: "airline",
        },
      },
      {
        fact: "Austrian Airlines' first Starlink aircraft, A320neo OE-LXF, took off on its first scheduled flight to Porto in September 2026. Austrian aims to have 20 of its aircraft fitted with Lufthansa Group Wi-Fi powered by Starlink by the end of the 2026/27 winter flight schedule, free for all Miles & More members and Travel ID users across all travel classes.",
        asOf: "2026-09-08",
        goals: [{ by: "2027-03-27" }],
        brands: ["OS"],
        source: {
          label: "PAX International (Austrian Airlines release)",
          url: "https://www.pax-intl.com/ife-connectivity/connectivity-and-satellites/2026/09/08/austrian-airlines-brings-starlink-high-speed-internet-onboard/",
          by: "report",
        },
      },
      {
        fact: "SWISS's first Starlink aircraft, A320neo HB-JDM, entered scheduled service on September 28, 2026 on LX1852 from Zurich to Thessaloniki. SWISS said then that it would soon equip three aircraft from the A320 family, and that it expected its entire fleet to have the technology by the end of 2029.",
        asOf: "2026-09-28",
        // "Soon" is the release's, said in the past tense beside the day it
        // was said: it names no day a goal could read.
        goals: [{ by: "2029-12-31" }],
        brands: ["LX"],
        source: {
          label: "PAX International (SWISS release)",
          url: "https://www.pax-intl.com/ife-connectivity/connectivity-and-satellites/2026/09/29/swiss-connects-passengers-with-starlink-wi-fi-onboard/",
        },
      },
      {
        // The release names no individual carrier — only "all our airlines" —
        // so this says group-wide and stops there.
        fact: "The Lufthansa Group–Starlink agreement covers all of the group's around 850 aircraft across all its airlines, with gradual introduction then due to begin in the second half of 2026 and the entire fleet to be equipped by 2029.",
        asOf: "2026-01-13",
        goals: [
          {
            by: "2026-08-19",
            since: "Lufthansa operated its first Starlink flight on August 19, 2026.",
          },
          { by: "2029-12-31" },
        ],
        source: {
          label: "Lufthansa Group newsroom",
          url: "https://newsroom.lufthansagroup.com/en/new-lufthansa-group-collaboration-with-starlink-high-speed-internet-on-all-fleets-across-all-airlines/",
        },
      },
      {
        fact: "SWISS said on September 28, 2026 that its Starlink Wi-Fi is free for Miles & More members and Travel ID users, across all travel classes, from gate to gate.",
        asOf: "2026-09-28",
        brands: ["LX"],
        source: {
          label: "SWISS newsroom",
          url: "https://newsroom.swiss.com/en/from-gate-to-gate-always-online-iseltwald-launches-with-high-speed-internet-powered-by-starlink/",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "iag",
    // Brand-led naming: the searchable query is "does British Airways have
    // Starlink", and the constituent brands 301 here — a page titled for the
    // holding company answers a question nobody types. Aer Lingus and Iberia
    // have their own entries: both are flying Starlink, so a BA-only answer
    // is wrong for anyone who searched for them.
    name: "British Airways, Vueling & LEVEL (IAG)",
    shortName: "British Airways",
    iata: "BA",
    status: "installing",
    statusLabel: "Installing; 787-8s and A350-1000s done",
    // British Airways has published no count of equipped aircraft since its
    // March 19, 2026 media centre release, and the press report below names
    // tails but prints no total, so neither a count nor a "Yes" can be
    // printed. No year of ours either: "within the next two years" names no
    // finish date.
    headline: "Does British Airways Have Starlink? Installing Fleet-Wide",
    summary:
      "British Airways said on March 19, 2026 that it was fitting Starlink to its 787-8 fleet and that its whole fleet of more than 300 aircraft, not BA Cityflyer, would have it within two years, free in every cabin. A report citing its Wi-Fi pages, checked November 9, 2026, says you log in with a British Airways Club or partner frequent flyer account. A press report of December 12, 2026 put it on all its 787-8s and A350-1000s and on 14 of its 16 Boeing 777-300s, naming each aircraft. The IAG deal (announced November 2025) covers 500+ aircraft, including Aer Lingus and Iberia.",
    aliases: ["british-airways", "vueling", "level"],
    ownBrand: { alias: "british-airways" },
    // IAG's deal is the one word held for Vueling and for LEVEL; nothing
    // reports either flying. LEVEL has flown under its own LL code since
    // December 1, 2025 (Travel Extra, December 8, 2025); before that its
    // flights carried Iberia's.
    brandCodes: {
      VY: {
        name: "Vueling",
        alias: "vueling",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
      LL: {
        name: "LEVEL",
        alias: "level",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
      },
    },
    facts: [
      {
        // The old wording's "no paid tiers or loyalty gates" was sourced to a
        // Runway Girl article no client can open, and it does not survive
        // checking: IAG's release says nothing about pricing or cabins at all.
        // The free-in-every-cabin promise is British Airways' own, below.
        fact: "On November 6, 2025 IAG announced a partnership to implement Starlink-enabled high-speed Wi-Fi on Aer Lingus, British Airways, Iberia, LEVEL and Vueling aircraft, more than 500 across the group, with the first aircraft then due to go live in early 2026.",
        asOf: "2025-11-06",
        goals: [
          {
            by: "2026-04-30",
            since:
              "British Airways flew its first Starlink flight on March 19, 2026. We hold no statement from Vueling or LEVEL that either has an aircraft flying with Starlink.",
          },
        ],
        // IAG publishes press notices only as PDFs — iairgroup.com's
        // /press-releases/2025/iag-announces-strategic-investment-in-wifi/ 302s
        // to 20251106-iag-starlink-partnership-press-notice.pdf, and Wayback
        // holds no HTML version of it. A PDF is bytes no reader-side check can
        // search, so this cites the same-day report that quotes the release's
        // three assertable claims: the five brands, "over 500 aircraft", and a
        // first aircraft online in "early 2026".
        source: {
          label: "Head for Points (reporting IAG's 6 November 2025 release)",
          url: "https://www.headforpoints.com/2025/11/06/british-airways-starlink-wifi-deal/",
        },
      },
      {
        // Must stay ahead of the first-flight fact of the same date: the
        // flight answer prints the first current fact of the newest date, and
        // this one is the fleet-wide answer.
        fact: "British Airways says Starlink is available to all customers, in every cabin, free of charge, and that its entire fleet of more than 300 aircraft will have it within two years, covering its long-haul and short-haul fleets but excluding BA Cityflyer. It said it was then fitting Starlink to its 787-8 fleet.",
        asOf: "2026-03-19",
        // "Within two years" is British Airways' own, and stays: it names a
        // length of time, not a year, and "by 2028" or "by March 2028" would
        // be our arithmetic in its mouth, a figure its release does not print.
        // The goal reads the two years from the day it was said, so from
        // March 20, 2028 the note follows the fact.
        goals: [{ by: "2028-03-19" }],
        brands: ["BA"],
        source: {
          label: "British Airways media centre",
          url: "https://mediacentre.britishairways.com/news/19032026/british-airways-first-starlink-flight-takes-off-making-the-airline-the-first-in-the-uk-to-launch-the-fastest-wi-fi-in-the-sky",
          by: "airline",
        },
      },
      {
        // British Airways names no tail for this flight. Head for Points named
        // one itself, with no source, so the first flight is told in the
        // airline's own words of the day.
        fact: "British Airways became the first UK airline to launch Starlink Wi-Fi on March 19, 2026, on a flight to Houston, Texas; the 787-8 bound for Houston was the first aircraft in its fleet to be connected.",
        asOf: "2026-03-19",
        brands: ["BA"],
        source: {
          label: "British Airways media centre",
          url: "https://mediacentre.britishairways.com/news/19032026/british-airways-first-starlink-flight-takes-off-making-the-airline-the-first-in-the-uk-to-launch-the-fastest-wi-fi-in-the-sky",
          by: "airline",
        },
      },
      {
        // British Airways itself still gives no count. This is a press report
        // that names each fitted tail: 12 787-8s (G-ZBJA to G-ZBJM, no L), 14
        // 777-300s (G-STBA to G-STBN) and 18 A350-1000s (G-XWBA to G-XWBS, no
        // Q). It prints no total, and calls the 787-8 fleet both "eight" and
        // the 12 it lists, so no count is held: 44 would be our arithmetic.
        fact: "As of December 12, 2026, British Airways had Starlink on its entire Boeing 787-8 fleet, the last being G-ZBJE, on all 18 of its Airbus A350-1000s and on 14 of its 16 Boeing 777-300s, with the last two 777-300s expected within a week.",
        asOf: "2026-12-12",
        goals: [
          {
            by: "2026-12-19",
            since: "We hold no later report that British Airways has fitted the last two.",
          },
        ],
        brands: ["BA"],
        source: {
          label: "Paddle Your Own Kanoo",
          url: "https://www.paddleyourownkanoo.com/2026/12/12/british-airways-has-now-installed-superfast-starlink-wi-fi-on-its-entire-boeing-787-8-dreamliner-fleet/",
          by: "report",
        },
      },
      {
        // "Entire fleet" and "every cabin" say nothing of where it works, and
        // British Airways flies to China and India.
        fact: "British Airways says Starlink works over oceans and around the poles, but that it currently has no service over countries including China, Russia, India and North Korea, Aviation Wire reported.",
        asOf: "2026-12-27",
        sideNote: true,
        brands: ["BA"],
        source: {
          label: "Aviation Wire (Japanese)",
          url: "https://www.aviationwire.jp/archives/357420",
          secondHand: true,
          by: "report",
        },
      },
      {
        // The March 2026 release names no login, and Airliner World's review of
        // September 26, 2026 met none. This report, Opodo (November 23) and
        // others since describe one. British Airways' own page does not open
        // for us, so the words stay the report's.
        fact: "British Airways' Starlink Wi-Fi is free in every cabin for members of The British Airways Club or a partner airline's frequent flyer programme, Reward Flight Finder reported, citing British Airways' own Wi-Fi pages as checked on November 9, 2026. You log in with those details. Joining the Club is free, and members of a partner programme add their number to the booking before they fly.",
        asOf: "2026-11-09",
        brands: ["BA"],
        source: {
          label: "Reward Flight Finder",
          url: "https://rewardflightfinder.com/news-and-advice/british-airways-to-roll-out-free-wifi-on-all-flights-with-space-x-s-starlink",
          secondHand: true,
          by: "report",
        },
      },
    ],
  },
  {
    slug: "aer-lingus",
    name: "Aer Lingus",
    shortName: "Aer Lingus",
    iata: "EI",
    status: "installing",
    statusLabel: "Transatlantic done, short-haul started",
    // No tail count on purpose: FlyerTalk and aggregator counts disagree (1 to
    // 10 aircraft) and no first-party source publishes one.
    summary:
      "Aer Lingus says free Starlink is on all its transatlantic routes (November 18, 2026). Short-haul fitting had started by November 23, 2026 (A320ceo EI-DVM first), when Aer Lingus said 29 short-haul aircraft were expected to have it in early 2027.",
    facts: [
      {
        fact: "Aer Lingus has started fitting Starlink to its short-haul fleet, beginning with Airbus A320ceo EI-DVM on select European services. 29 short-haul aircraft are expected to have it in early 2027, starting with flights to Spain, Portugal and Morocco. Wi-Fi is free.",
        asOf: "2026-11-23",
        // "In early 2027", read to the end of April, as the file reads "early".
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Aer Lingus media centre",
          url: "https://mediacentre.aerlingus.com/pressrelease/details/108/26607",
          by: "airline",
        },
      },
      {
        fact: "Aer Lingus says free Starlink Wi-Fi is already available across all of its transatlantic routes.",
        asOf: "2026-11-18",
        source: {
          label: "Aer Lingus media centre",
          url: "https://mediacentre.aerlingus.com/pressrelease/details/108/26586",
        },
      },
      {
        fact: "Aer Lingus' first Starlink aircraft, Airbus A330 EI-EIN, flew EI105 from Dublin to New York JFK on March 29, 2026, with Wi-Fi available across all cabins for free. Aer Lingus will equip all aircraft in a phased rollout, beginning with aircraft flying to North America, followed by those serving European destinations, and expects Starlink across its long-haul fleet by Q1 2027.",
        asOf: "2026-03-29",
        goals: [{ by: "2027-03-31" }],
        source: {
          label: "Aer Lingus media centre",
          url: "https://mediacentre.aerlingus.com/news/work-stream-or-game-aer-lingus-takes-off-with-starlink-the-fastest-wi-fi-in-the-sky/29032026",
          by: "airline",
        },
      },
      {
        fact: "On November 6, 2025 IAG announced a partnership to implement Starlink-enabled high-speed Wi-Fi on Aer Lingus, British Airways, Iberia, LEVEL and Vueling aircraft, more than 500 across the group, with the first aircraft then due to go live in early 2026.",
        asOf: "2025-11-06",
        goals: [
          {
            by: "2026-04-30",
            since:
              "Aer Lingus said on March 29, 2026 that it had equipped its first aircraft, Airbus A330 EI-EIN.",
          },
        ],
        source: {
          label: "Head for Points (reporting IAG's 6 November 2025 release)",
          url: "https://www.headforpoints.com/2025/11/06/british-airways-starlink-wifi-deal/",
        },
      },
    ],
  },
  {
    slug: "iberia",
    name: "Iberia",
    shortName: "Iberia",
    iata: "IB",
    status: "installing",
    statusLabel: "A321XLR fleet done, short-haul started",
    // Iberia gives a count (17) but no fleet total, so the headline names the
    // count and its month rather than a share; the summary carries the spring
    // 2027 date.
    headline: "Does Iberia Have Starlink? 17 Aircraft as of December 2026",
    // Iberia's own release (grupo.iberia.com, which 403s every automated
    // client) also gives a flight number and an end-2026 fleet share; neither
    // appears on a readable copy, so neither is published here.
    summary:
      "Free Starlink in every cabin on 17 aircraft as of December 1, 2026 (all eight A321XLRs, five A330-300s, three A350s and the first A320neo), when Iberia planned to finish the whole fleet in spring 2027. First flight June 23, 2026 (A330-300 EC-MAA, Madrid to Sao Paulo); part of IAG's 500+ aircraft Starlink deal. Its sister airline Iberia Express began on November 26, 2026 and had it on eight A320-family aircraft of its own as of December 15, 2026.",
    facts: [
      {
        fact: "Iberia has Starlink installed and switched on in 17 aircraft: eight A321XLRs, five A330-300s, three A350s and one A320neo (EC-NZP), its first short-haul aircraft with it. It plans to finish the whole fleet in spring 2027. Free for every passenger regardless of cabin or fare, at up to 500 Mbps.",
        asOf: "2026-12-01",
        goals: [{ by: "2027-06-20" }],
        source: {
          label: "ON Economia (in Spanish)",
          url: "https://www.elnacional.cat/oneconomia/es/empresas/iberia-wifi-elon-musk-17-aviones-toda-flota-primavera-2027_1734224_102.html",
          by: "report",
        },
      },
      {
        // Iberia Express's own count, on its own aircraft: never added to
        // Iberia's 17, which is two weeks older.
        fact: "Iberia Express had Starlink on eight Airbus A320-family aircraft as reported on December 15, 2026, with installs on more of them scheduled. Almost 40,000 customers had connected since it began on November 26, 2026.",
        asOf: "2026-12-15",
        source: {
          label: "Forbes España (in Spanish)",
          url: "https://forbes.es/ultima-hora/1089344/iberia-express-roza-los-40-000-pasajeros-conectados-al-wifi-gratuito-de-starlink-en-tres-semanas/",
          by: "report",
        },
      },
      {
        fact: "Iberia Express switched on free Starlink Wi-Fi on its first two aircraft on November 26, 2026, on flights to Mallorca and Gran Canaria. It said it planned to fit its whole Airbus A320-family fleet, free for every passenger regardless of cabin.",
        asOf: "2026-11-26",
        source: {
          label: "Mallorca.com",
          url: "https://www.mallorca.com/en/magazin/news/iberia-express-free-wifi-mallorca",
          by: "report",
        },
      },
      {
        fact: "Iberia Express said on November 18, 2026 that it was about to start installing Starlink on its first aircraft and expected to equip 16 of its Airbus A321neo and A320ceo within two months of that date, free for every passenger regardless of cabin, on routes linking Madrid with the Canary and Balearic Islands.",
        asOf: "2026-11-18",
        goals: [
          {
            by: "2027-01-18",
            since: "Iberia Express had Starlink on eight aircraft as of December 15, 2026.",
          },
        ],
        source: {
          label: "Europa Press",
          url: "https://www.europapress.es/economia/noticia-iberia-express-inicia-instalacion-conexion-starlink-espera-transformar-16-aviones-dos-meses-20261118115042.html",
        },
      },
      {
        fact: "All eight of Iberia's Airbus A321XLRs have Starlink; Iberia reported on November 12, 2026 that the last, EC-OIL, had left its La Muñoza maintenance base. The service is free for all passengers regardless of cabin or fare type, available from boarding; to log in, passengers connect to the Iberia network and enter their email address or their frequent flyer number. It is already installed on several of Iberia's A350s and A330s.",
        asOf: "2026-11-12",
        source: {
          label: "Aviacionline",
          url: "https://www.aviacionline.com/english/commercial-aviation/europe/spain/all-of-iberia-s-a321xlrs-now-have-starlink-on-board_a6af5a5d74aa3de49099284b9",
          by: "report",
        },
      },
      {
        fact: "The first Iberia aircraft fitted with Starlink, an Airbus A330-300 registered EC-MAA, departed Madrid-Barajas for Sao Paulo Guarulhos shortly before midnight on June 23, 2026.",
        asOf: "2026-06-23",
        source: {
          label: "AeroTime",
          url: "https://www.aerotime.aero/articles/iberia-completes-first-commercial-flight-with-starlink-wi-fi-onboard",
        },
      },
      {
        fact: "Iberia's first aircraft equipped with free high-speed Wi-Fi powered by Starlink, registered EC-MAA and operating to São Paulo, is the first aircraft in the airline's fleet to feature Starlink connectivity.",
        asOf: "2026-06-24",
        source: {
          label: "PAX International (Iberia release)",
          url: "https://www.pax-intl.com/passenger-services/terminal-news/2026/06/24/iberia%E2%80%99s-free-high-speed-starlink-wi-fi-takes-flight/",
        },
      },
      {
        fact: "On November 6, 2025 IAG announced a partnership to implement Starlink-enabled high-speed Wi-Fi on Aer Lingus, British Airways, Iberia, LEVEL and Vueling aircraft, more than 500 across the group, with the first aircraft then due to go live in early 2026.",
        asOf: "2025-11-06",
        goals: [
          {
            by: "2026-04-30",
            since:
              "Iberia's first aircraft with Starlink, Airbus A330-300 EC-MAA, left Madrid for Sao Paulo on June 23, 2026.",
          },
        ],
        source: {
          label: "Head for Points (reporting IAG's 6 November 2025 release)",
          url: "https://www.headforpoints.com/2025/11/06/british-airways-starlink-wifi-deal/",
        },
      },
    ],
  },
  {
    slug: "air-france",
    name: "Air France",
    shortName: "Air France",
    iata: "AF",
    status: "installing",
    statusLabel: "Mostly done",
    summary:
      "Air France's free high-speed Wi-Fi, for which it chose Starlink in 2024, was on 70% of its fleet as of November 3, 2026, by its own account. It then expected 80% by the end of 2026 and aimed for the whole fleet in 2027. Free in every cabin with a Flying Blue login.",
    facts: [
      {
        // Air France's newsroom and Aviation24.be both refuse automated readers;
        // Aeronews Global carries the same winter release on a readable page,
        // regional aircraft included. It never names Starlink: the 2024 release
        // below is what ties Air France's free Wi-Fi to Starlink.
        fact: "Air France said on November 3, 2026 that 70% of its fleet was equipped with its free high-speed Wi-Fi, that this would reach 80% by the end of 2026, and that it aimed for a fully equipped fleet, including regional aircraft, in 2027.",
        asOf: "2026-11-03",
        goals: [{ by: "2026-12-31" }, { by: "2027-12-31" }],
        source: {
          label: "Aeronews Global",
          url: "https://aeronewsglobal.com/more-destinations-for-air-frances-new-la-premiere-cabin-this-winter/",
          secondHand: true,
        },
      },
      {
        fact: "Nearly 60% of Air France's fleet had Starlink installed, with the airline then hoping to complete the rollout by the end of 2026.",
        asOf: "2026-06-08",
        superseded: true,
        replacedBy: { asOf: "2026-11-03", opens: "Air France said on November 3, 2026 that 70%" },
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/air-france-free-starlink-wi-fi/",
        },
      },
      {
        fact: "Air France then expected to equip around a third of its aircraft with Starlink by the end of 2025 and its entire fleet by the end of 2026.",
        asOf: "2025-09-23",
        superseded: true,
        replacedBy: { asOf: "2026-06-08", opens: "Nearly 60% of Air France's fleet" },
        source: {
          label: "Aviation Week",
          url: "https://aviationweek.com/air-transport/interiors-connectivity/air-france-pushes-ahead-starlink-connectivity-installations",
        },
      },
      {
        // corporate.airfrance.com sits behind a Cloudflare challenge that no
        // automated client clears (the path is right — a Wayback capture proves
        // the page exists — it is bot-blocked, not dead). This is the same Air
        // France release carried verbatim on a wire that is readable.
        fact: "Air France chose Starlink for its onboard Wi-Fi, offering it completely free of charge in all travel cabins, accessible by logging into a Flying Blue account, which customers without one can create onboard in a few clicks, free.",
        asOf: "2024-09-27",
        source: {
          label: "Air France press release (WebWire)",
          url: "https://www.webwire.com/ViewPressRel.asp?aId=327474",
          by: "airline",
          mirror:
            "https://web.archive.org/web/20260703071359/https://corporate.airfrance.com/en/press-releases/complimentary-high-speed-wifi-now-available-board-air-france-flights",
        },
      },
    ],
  },
  {
    slug: "sas",
    name: "SAS Scandinavian Airlines",
    shortName: "SAS",
    iata: "SK",
    status: "installing",
    // Still `installing`: the A320neos are done, the other types are not.
    statusLabel: "A320neo fleet done, first A350",
    summary:
      "All 81 A320neos, around 70% of the SAS fleet, had Starlink as of September 1, 2026, when SAS said further installations, on the remaining aircraft types, were planned before the end of 2026. On December 8, 2026 SAS said its first A350 had completed its Starlink installation. Free gate-to-gate for EuroBonus members; SAS said in March 2026 that customers of the mobile operator 3 would get it free too.",
    facts: [
      {
        // SAS said it in a post on X, which turns automated readers away; its
        // newsroom carries no release of it. Drive Tesla Canada quotes the
        // post word for word: "Our first A350 has completed its Starlink
        // installation and has landed safely in San Francisco. A major
        // milestone as we bring fast, seamless connectivity to our long-haul
        // fleet. Free WiFi for EuroBonus members, brought to you by 3." One
        // aircraft, so the A350 is not called a Starlink type anywhere.
        fact: "SAS said on December 8, 2026 that its first A350 had completed its Starlink installation and landed in San Francisco, a milestone as it brings connectivity to its long-haul fleet, with free Wi-Fi for EuroBonus members.",
        asOf: "2026-12-08",
        source: {
          label: "Drive Tesla Canada",
          url: "https://driveteslacanada.ca/news/sas-starlink-first-airbus-a350-long-haul/",
          secondHand: true,
          by: "report",
        },
      },
      {
        fact: "SAS went live with Starlink on March 24, 2026, the first airline in Europe to introduce it on an Airbus A320, rolling out across the A320 fleet first, with additional aircraft types then due to follow later in 2026, subject to regulatory approvals.",
        asOf: "2026-03-24",
        goals: [
          {
            by: "2026-12-31",
            since:
              "SAS said on December 8, 2026 that its first A350 had completed its Starlink installation.",
          },
        ],
        source: {
          label: "SAS Group press release",
          url: "https://www.sasgroup.net/newsroom/press-releases/2026/sas-goes-live-with-starlink-high-speed-wifi/",
          by: "airline",
        },
      },
      {
        // Was cited to flysas.com, an undated product page that 403s to every
        // automated client — so it was neither datable nor checkable. SAS's own
        // release carries the same claim verbatim and is readable.
        fact: "SAS gives EuroBonus members free gate-to-gate connectivity, enabled from March 24, 2026 through a partnership with mobile network operator 3.",
        asOf: "2026-03-24",
        source: {
          label: "SAS Group press release",
          url: "https://www.sasgroup.net/newsroom/press-releases/2026/sas-goes-live-with-starlink-high-speed-wifi/",
          by: "airline",
        },
      },
      {
        fact: "SAS completed Starlink installation across its entire Airbus A320neo fleet in just six months, with all 81 A320neo aircraft now equipped. The A320neo fleet represents around 70% of SAS' total fleet; SAS said on September 1, 2026 that installation preparations were progressing for the remaining aircraft types, with further installations planned before the end of 2026.",
        asOf: "2026-09-01",
        goals: [
          {
            by: "2026-12-31",
            since:
              "SAS said on December 8, 2026 that its first A350 had completed its Starlink installation.",
          },
        ],
        statedCount: {
          count: 81,
          counts: "A320neos",
          whole: "its whole A320neo fleet",
          by: "airline",
        },
        source: {
          label: "SAS Group press release",
          url: "https://www.sasgroup.net/newsroom/press-releases/2026/sas-completes-starlink-installation-across-entire-airbus-a320neo-fleet-in-just-six-months/",
        },
      },
      {
        fact: "SAS said on March 20, 2026 that EuroBonus members, newly enrolled ones included, and customers of the mobile operator 3, its partner in Denmark and Sweden, would get free Wi-Fi on its aircraft with Starlink.",
        asOf: "2026-03-20",
        source: {
          label: "SAS Group press release",
          url: "https://www.sasgroup.net/newsroom/press-releases/2026/sas-enters-strategic-partnership-with-3/",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "westjet",
    name: "WestJet",
    shortName: "WestJet",
    iata: "WS",
    status: "installing",
    statusLabel: "Installing",
    summary:
      "WestJet says its Wi-Fi presented by TELUS is on 100-plus 737s (help page, read December 29, 2026); its October 9, 2025 release called it powered by Starlink. Its 737-8 MAX and 737-800 come in layouts with and without it; its 737-700 and 787-9 pages list only Wi-Fi for a fee, and the Dash 8-400 has none. Free for WestJet Rewards members.",
    facts: [
      {
        // WestJet's own type pages, one fact for each: its overview of the
        // fleet says none of this. A type with two layouts gives no yes for a
        // flight, and these say "presented by TELUS", not Starlink, so they
        // stay read facts and build no statement rule.
        fact: "WestJet's page for the 737-8 MAX shows two cabin layouts, one with free high-speed Wi-Fi presented by TELUS for WestJet Rewards members and one with Wi-Fi for a fee.",
        accessed: "2026-11-27",
        source: {
          label: "WestJet (737-8 MAX page)",
          url: "https://www.westjet.com/en-ca/aircraft/boeing-737-8-max",
          by: "airline",
        },
      },
      {
        fact: "WestJet's page for the 737-800 shows two cabin layouts, one with free high-speed Wi-Fi presented by TELUS for WestJet Rewards members and one with Wi-Fi for a fee.",
        accessed: "2026-11-27",
        source: {
          label: "WestJet (737-800 page)",
          url: "https://www.westjet.com/en-ca/aircraft/boeing-737-800-next-generation",
          by: "airline",
        },
      },
      {
        fact: "WestJet's page for the 737-700 lists only Wi-Fi for a fee.",
        accessed: "2026-11-27",
        source: {
          label: "WestJet (737-700 page)",
          url: "https://www.westjet.com/en-ca/aircraft/boeing-737-700-next-generation",
          by: "airline",
        },
      },
      {
        fact: "WestJet's page for the Dash 8-400 says that aircraft has no in-flight Wi-Fi.",
        accessed: "2026-11-27",
        source: {
          label: "WestJet (Dash 8-400 page)",
          url: "https://www.westjet.com/en-ca/aircraft/dehavilland-dash-8-400",
          by: "airline",
        },
      },
      {
        // Names a group of aircraft (ex-Swoop, ex-Sunwing, the 180-seat 737s)
        // that a booking cannot identify, so it answers no flight.
        fact: "WestJet said it had finished refitting all aircraft formerly flown by Swoop or Sunwing, with fast and free WestJet Wi-Fi presented by TELUS among the upgrades, and that the 737s that briefly had 180 seats now fly with it too.",
        asOf: "2026-08-18",
        source: {
          label: "WestJet news release",
          url: "https://westjet.mediaroom.com/2026-08-18-WestJet-celebrates-major-milestone-in-inflight-experience-transformation",
        },
      },
      {
        fact: "WestJet equipped its 100th aircraft with Wi-Fi presented by TELUS and powered by Starlink, the world's largest fleet of Starlink-equipped 737s, free for WestJet Rewards members.",
        asOf: "2025-10-09",
        source: {
          label: "WestJet media room",
          url: "https://westjet.mediaroom.com/2025-10-09-SKY-HIGH-STREAMING-ALERT-WestJet-equips-its-100th-aircraft-with-WestJet-Wi-Fi,-presented-by-TELUS,-free-for-WestJet-Rewards-members",
          by: "airline",
        },
      },
      {
        // WestJet has published no count newer than the October 2025 release
        // and no word that its end-of-2025 737 target was met; this undated
        // help page is its current wording, so the page says only that.
        fact: "WestJet says WestJet Wi-Fi presented by TELUS is available in over 100 aircraft across its 737 fleet, and that travellers can look up their flight on the WestJet Flight Guide within 72 hours of departure to see whether it is available. On aircraft that offer WestJet Connect, Wi-Fi is for a fee. Only WestJet Rewards members can use WestJet Wi-Fi: you can sign up free during the flight, and one account connects up to three devices.",
        accessed: "2026-12-29",
        source: {
          label: "WestJet (Wi-Fi help page)",
          url: "https://www.westjet.com/en-ca/help/westjet-wifi",
          by: "airline",
        },
      },
      {
        // The 2024 wide-body plan below ends with 2026; five weeks before that
        // date WestJet's own 787-9 page still describes the older paid system.
        fact: "WestJet's page for its 787-9 lists Wi-Fi access for a fee, with inflight entertainment on WestJet Connect.",
        accessed: "2026-12-04",
        source: {
          label: "WestJet (787-9 Dreamliner page)",
          url: "https://www.westjet.com/en-ca/aircraft/boeing-787-9-dreamliner",
        },
      },
      {
        // The announcement itself, so the plan is WestJet's wording and not a
        // blog's reading of it. A plan is all a 2024 page can support, and
        // WestJet has not said either date was met.
        fact: "Announcing the TELUS partnership, WestJet said it planned to complete installation on its modern narrowbody fleet by the end of 2025, and that all wide-body aircraft were planned to be upgraded by the end of 2026.",
        asOf: "2024-07-24",
        goals: [
          {
            by: "2025-12-31",
            since:
              "WestJet's Wi-Fi help page, read December 29, 2026, says the service is in over 100 aircraft across its 737 fleet, and gives no word that the narrowbody plan was met.",
          },
          {
            by: "2026-12-31",
            since:
              "WestJet's page for its 787-9, read December 4, 2026, lists Wi-Fi access for a fee.",
          },
        ],
        source: {
          label: "WestJet news release",
          url: "https://www.westjet.com/en-ca/news/2024/westjet-and-telus-form-partnership-to-revolutionize-guest-experi",
        },
      },
    ],
  },
  {
    slug: "virgin-atlantic",
    name: "Virgin Atlantic",
    shortName: "Virgin Atlantic",
    iata: "VS",
    status: "installing",
    statusLabel: "A350 fleet done",
    summary:
      "All 12 A350s done June 2, 2026, five months early. Virgin Atlantic's own page, read on December 30, 2026, said installs on its 787s began in November 2026 and were expected to be completed in early 2027, with Starlink on only some 787 flights before that. As reported on June 2, 2026, the A330neos were to follow in 2027, when Virgin planned to finish the fleet.",
    facts: [
      {
        // Virgin's own 787 Wi-Fi page, which carries no date: "Installations
        // began in November 2026, and we expect them to be completed in early
        // 2027." Until December 23 it still put the start in the future tense.
        // It names no aircraft and gives no count.
        fact: "Virgin Atlantic says Starlink installations on its Boeing 787 fleet began in November 2026 and expects them to be completed in early 2027. Until then, it says, some 787 flights have Starlink and others keep the existing Wi-Fi, which is paid, with a full-flight messaging pass from £2.99.",
        accessed: "2026-12-30",
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Virgin Atlantic (B787 connectivity)",
          url: "https://www.virginatlantic.com/en-US/experience/inflight-entertainment/connectivity/b787",
          by: "airline",
        },
      },
      {
        fact: "Virgin Atlantic completed Starlink across all 12 of its A350s, five months ahead of schedule; 75% of customers now connect during an A350 flight, compared with 10% across the rest of the fleet.",
        asOf: "2026-06-02",
        source: {
          label: "Head for Points",
          url: "https://www.headforpoints.com/2026/06/02/virgin-atlantic-completes-a350-starlink-rollout/",
          by: "report",
        },
      },
      {
        // The source says A330neo installs COMMENCE in 2027; the old wording
        // said they complete by then, inverting it.
        fact: "As reported on June 2, 2026, Virgin Atlantic's Boeing 787 Starlink project was not expected to start until the second half of 2026, with A330neo installs then expected to commence at some point in 2027, after the 787 project. The airline said it planned to deliver 100% Starlink connectivity across its fleet in 2027.",
        asOf: "2026-06-02",
        goals: [
          {
            by: "2026-12-31",
            since:
              "Virgin Atlantic's own page, read December 30, 2026, says the 787 installs began in November 2026.",
          },
          { by: "2027-12-31" },
        ],
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/virgin-atlantic-free-starlink-wi-fi/",
        },
      },
      {
        fact: "Virgin Atlantic said on June 17, 2026 that its free Starlink Wi-Fi for Flying Club members was already on one third of its fleet, with the whole fleet planned for 2027.",
        asOf: "2026-06-17",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Virgin Atlantic press release",
          url: "https://www.virginatlantic.com/corporate/media/press-releases/game-on-virgin-atlantic-partners-with-sport-24",
          by: "airline",
        },
      },
      {
        fact: "Announcing Starlink on July 8, 2025, Virgin Atlantic said it would be free for Flying Club members, gate to gate, in all cabins.",
        asOf: "2025-07-08",
        source: {
          label: "Virgin Atlantic press release",
          url: "https://www.virginatlantic.com/corporate/media/press-releases/wi-fly-virgin-atlantic-becomes-the-first-uk-airline-to-announce-free-fleet-wide-starlink",
          by: "airline",
        },
      },
    ],
  },
  {
    // Every sentence is Virgin Australia's own, but for a report of flights
    // that resumed. Its Starlink is on the Doha
    // flights Qatar Airways flies for it (VA1-VA29), on Qatar's aircraft; the
    // flights it flies itself use Intelsat. Their flight answers are built in
    // qatar-operated.ts from Qatar's 777 rule, not from these facts.
    slug: "virgin-australia",
    name: "Virgin Australia",
    shortName: "Virgin Australia",
    iata: "VA",
    status: "installing",
    partnerOperated: true,
    statusLabel: "Partner-operated Doha flights only",
    headline: "Does Virgin Australia Have Starlink? Only on Qatar-Operated Doha Flights",
    title: "Virgin Australia Starlink: Only Qatar-Operated VA1-29",
    flightFacts: false,
    summary:
      "Virgin Australia says Qatar Airways operates its Doha flights, VA1 to VA29, on Boeing 777 aircraft with complimentary Starlink Wi-Fi for all passengers, and that Starlink is available on the Boeing 777 now and other select aircraft. The flights it operates itself use Intelsat's Wi-Fi Onboard.",
    facts: [
      {
        // Only the part that opens without a membership is used: the services
        // "suspended in March" saw their first flights "this week", with VA16
        // leaving Doha "on Tuesday" and VA22 "on Wednesday night" (December 8
        // and 9, 2026). qatar-operated.ts rests on it.
        fact: "Virgin Australia's Doha flights to Brisbane and Perth, suspended in March 2026, resumed in the week of December 7, 2026: VA16 left Doha for Brisbane on December 8 and VA22 for Perth on December 9.",
        asOf: "2026-12-10",
        source: {
          label: "Australian Aviation",
          url: "https://australianaviation.com.au/2026/12/virgins-doha-flights-resume-to-brisbane-and-perth/",
          by: "report",
        },
      },
      {
        fact: "Virgin Australia says passengers on its new Doha flights travel on Qatar Airways' Boeing 777 aircraft, with complimentary high-speed Starlink Wi-Fi available onboard for all passengers through the entire journey. The release names these flights VA1-29.",
        asOf: "2025-06-12",
        source: {
          label: "Virgin Australia newsroom",
          url: "https://www.virginaustralia.com/au/en/newsroom/2025/6/virgin-australia-takes-off-to-doha/",
          by: "airline",
        },
      },
      {
        fact: "Virgin Australia says passengers on its Melbourne-Doha flights, launched December 1, 2025, travel on Qatar Airways' Boeing 777 aircraft, with complimentary high-speed Starlink Wi-Fi available onboard for all passengers through the entire journey.",
        asOf: "2025-12-01",
        source: {
          label: "Virgin Australia newsroom",
          url: "https://www.virginaustralia.com/au/en/newsroom/2025/12/virgin-australia-to-take-off-with-first-ever-melbourne-doha-flights/",
          by: "airline",
        },
      },
      {
        fact: "Virgin Australia says Qatar Airways operates its Australia-Doha routes on its behalf with VA flight numbers VA1 to VA29, with complimentary high-speed Starlink Wi-Fi for all passengers through the entire journey to Doha; terms apply, and Starlink is available on the Boeing 777 now and other select aircraft. Sydney and Melbourne services resumed on June 15, 2026, and Brisbane and Perth services are due to resume in December 2026.",
        accessed: "2026-11-30",
        // Met sooner, by the report below: its day is the goal's.
        goals: [
          {
            by: "2026-12-10",
            since:
              "Australian Aviation reported on December 10, 2026 that the Brisbane and Perth services had resumed.",
          },
        ],
        source: {
          label: "Virgin Australia: Qatar Airways-operated flights",
          url: "https://www.virginaustralia.com/au/en/travel-info/flying-with-us/qatar-wetlease/",
          by: "airline",
        },
      },
      {
        fact: "Virgin Australia's own inflight Wi-Fi is Intelsat's Wi-Fi Onboard, using 2Ku technology. Its rollout does not include the F100, A320 or B737-700 aircraft, and Virgin Australia cannot guarantee an aircraft has it. Beyond, Velocity Platinum, Platinum Plus and Business Class guests get complimentary access; others can buy a pass.",
        accessed: "2026-11-30",
        source: {
          label: "Virgin Australia: inflight connectivity",
          url: "https://www.virginaustralia.com/au/en/travel-info/onboard-experience/inflight-connectivity/",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "copa",
    aliases: ["copa-airlines"],
    name: "Copa Airlines",
    shortName: "Copa",
    titleName: "Copa Airlines",
    iata: "CM",
    status: "installing",
    statusLabel: "Installing",
    summary:
      "Copa said in its third-quarter results of November 18, 2026 that about one-quarter of its fleet had Starlink and that it expected full implementation by mid-2027; its second-quarter results, as reported in August 2026, had said the first half of 2027. Its first aircraft with Starlink, 737 MAX 9 HP-9901CMP, flew its inaugural Starlink flight on July 4, 2026. Free for ConnectMiles elites, Business Class and Starlink Residential or Roam subscribers; others buy access.",
    facts: [
      {
        // Copa Holdings' own third-quarter release, as filed with the SEC
        // (6-K, exhibit 99.1). It speaks for the company and names no
        // executive; it gives a share of the fleet, not a count.
        fact: "About one-quarter of Copa's fleet is equipped with Starlink, with full implementation expected by mid-2027, Copa Holdings said in its third-quarter results.",
        asOf: "2026-11-18",
        // "Mid-2027", read to the end of August, as Emirates' is.
        goals: [{ by: "2027-08-31" }],
        source: {
          label: "Copa Holdings (Q3 2026 results, filed with the SEC)",
          url: "https://www.sec.gov/Archives/edgar/data/1345105/000162828026075125/cpa3q26ex-991.htm",
        },
      },
      {
        // Copa Holdings' second-quarter results as a trade site reported them
        // the day after: the filing itself was not read for this fact. The
        // company's own target was already the first half of 2027 a month
        // after launch, so November's "mid-2027" restates it.
        fact: "Reporting Copa Holdings' second-quarter 2026 results, Aviación al Día wrote that Copa operated its first Starlink-equipped flight on July 4, 2026 and projects completing fleet-wide installation by the first half of 2027.",
        asOf: "2026-08-06",
        goals: [{ by: "2027-06-30" }],
        source: {
          label: "Aviación al Día",
          url: "https://aviacionaldia.com/en/2026/08/copa-holdings-reports-operating-profit-of-us-91-7-million-in-q2-2026.html",
          by: "report",
        },
      },
      {
        // copaair.com returns 401 to every automated client and has no archive
        // snapshot, so the launch facts are re-sourced to reachable trade press.
        fact: "Copa's first Starlink-equipped aircraft, a Boeing 737 MAX 9 registered HP-9901CMP, made its inaugural flight on July 4, 2026.",
        asOf: "2026-07-06",
        source: {
          label: "Aviación al Día",
          url: "https://aviacionaldia.com/en/2026/07/copa-airlines-revolutionizes-inflight-connectivity-in-latin-america-first-starlink-high-speed-internet-equipped-aircraft-takes-off.html/amp",
        },
      },
      {
        // A trade site's account of the launch-day plan. Copa's own results
        // gave the first half of 2027 a month later and mid-2027 in November.
        fact: "At the July 2026 launch, Copa planned to complete Starlink implementation across its entire fleet during the first quarter of 2027.",
        asOf: "2026-07-06",
        superseded: true,
        replacedBy: { asOf: "2026-11-18", opens: "About one-quarter of Copa's fleet" },
        source: {
          label: "Aviación al Día",
          url: "https://aviacionaldia.com/en/2026/07/copa-airlines-revolutionizes-inflight-connectivity-in-latin-america-first-starlink-high-speed-internet-equipped-aircraft-takes-off.html/amp",
        },
      },
      {
        fact: "Copa became the first airline in Latin America to offer Starlink Wi-Fi. Access is complimentary for ConnectMiles PreferMember Gold, Platinum and Presidential members, for Business Class passengers, and for customers with Starlink Residential or Starlink Roam subscriptions; all other passengers buy access through Starlink's onboard portal.",
        asOf: "2026-07-11",
        source: {
          label: "Future Travel Experience",
          url: "https://www.futuretravelexperience.com/2026/07/copa-airlines-becomes-first-in-latin-america-to-offer-starlink-inflight-connectivity/",
          by: "report",
        },
      },
      {
        fact: "Passengers without free access to Copa's Starlink buy it through Starlink's onboard portal at an introductory rate of US$2.50 per device, per flight, Aviación al Día reported on October 28, 2026.",
        asOf: "2026-10-28",
        source: {
          label: "Aviación al Día",
          url: "https://aviacionaldia.com/en/2026/10/how-starlink-works-on-copa-airlines-everything-you-need-to-know-about-the-new-inflight-wi-fi-service.html",
          by: "report",
        },
      },
    ],
  },
  {
    slug: "airbaltic",
    name: "airBaltic",
    shortName: "airBaltic",
    iata: "BT",
    status: "installing",
    statusLabel: "Installing",
    summary:
      "airBaltic was the first European airline to launch Starlink, in February 2025, and says it is still being installed across its A220-300 fleet. Its page, read December 30, 2026, calls it free from boarding through the flight and says to check with the crew whether your flight has it. The airline said in March 2026 that 28 aircraft had been equipped.",
    facts: [
      {
        // Slide 12: "Until March 2026 28 aircraft have been equipped with
        // Starlink". No statedCount: the airline has been in Chapter 11 since
        // September 2026 and is returning aircraft, so it is no figure for now.
        fact: "airBaltic's 2025 results presentation, dated March 11, 2026, says 28 aircraft had been equipped with Starlink by March 2026.",
        asOf: "2026-03-11",
        source: {
          label: "airBaltic 2025 results presentation",
          url: "https://assets.airbaltic.com/f/236210/x/c7cc9c2b25/air-baltic-corporation-as-2025-annual-results-presentation.pdf",
          by: "airline",
        },
      },
      {
        fact: "airBaltic became the first European airline to launch Starlink, with its first equipped A220-300 flying in February 2025 and installation continuing across the fleet.",
        asOf: "2025-02-21",
        source: {
          label: "airBaltic",
          url: "https://careers.airbaltic.com/en/news/articles/airbaltic-makes-history-as-the-first-european-airline-to-launch-spacex-s-starlink-in-flight-connectivity",
          by: "airline",
        },
      },
      {
        fact: "airBaltic advertises free Starlink internet from boarding through the flight, with no login required. It says Starlink is being gradually installed across its Airbus A220-300 fleet, that the rollout will continue through 2026, and to check with the crew whether it is available on your flight. The page gives no count of finished aircraft.",
        // airBaltic's product page carries no date of its own; this is when we
        // last read it, and it deliberately does not move the page's lastmod.
        accessed: "2026-12-30",
        goals: [{ by: "2026-12-31" }],
        source: {
          label: "airBaltic — internet on board",
          url: "https://www.airbaltic.com/en/extra-services/fast-and-free-internet-on-board",
          by: "airline",
        },
      },
      {
        // From court papers. No report says which of the aircraft that leave
        // have Starlink, so neither does this.
        fact: "airBaltic is handing aircraft back in its Chapter 11 case. If the court approves every request still open, the airline would keep 32 of the 54 Airbus A220-300s it had when the case began, BNN reported from court papers. We hold no word on how many of the aircraft that stay have Starlink.",
        asOf: "2026-12-30",
        sideNote: true,
        source: {
          label: "BNN (Baltic News Network)",
          url: "https://bnn-news.com/money/from-54-to-32-aircraft-court-documents-reveal-how-significantly-airbaltic-s-fleet-could-shrink-r5bf9gf",
          by: "report",
        },
      },
      {
        fact: "airBaltic filed for Chapter 11 bankruptcy protection in the United States on September 14, 2026. It said flights would continue as scheduled throughout the process, which it expected to take until around June 2027, Skift reported.",
        asOf: "2026-09-14",
        sideNote: true,
        goals: [{ by: "2027-06-30" }],
        source: {
          label: "Skift",
          url: "https://skift.com/2026/09/14/airbaltic-files-for-chapter-11-bankruptcy-protection-as-financial-pressures-mount/",
          by: "report",
        },
      },
      {
        fact: "Announcing its first Starlink flights in February 2025, airBaltic described free internet from boarding to landing, with no login required.",
        asOf: "2025-02-21",
        source: {
          label: "airBaltic",
          url: "https://careers.airbaltic.com/en/news/articles/airbaltic-makes-history-as-the-first-european-airline-to-launch-spacex-s-starlink-in-flight-connectivity",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "southwest",
    aliases: ["southwest-airlines"],
    name: "Southwest Airlines",
    shortName: "Southwest",
    iata: "WN",
    status: "installing",
    statusLabel: "Installing",
    // 100 of ~800 aircraft at the last count: an unqualified "Yes" would be the
    // wrong answer for most Southwest passengers. The headline carries the
    // dated plan rather than the count, which goes stale at the next install,
    // in Southwest's own words (its Q3 2026 results): installation "expected to
    // be complete in fall 2027". It once read "Whole Fleet Announced for Fall
    // 2027", which said as set what Southwest said it expected.
    headline:
      "Does Southwest Have Starlink? Rolling Out — Southwest Announced Fleet-Wide Completion Expected in Fall 2027",
    summary:
      "Southwest said on December 2, 2026 that 100 of its aircraft had Starlink. On October 15, 2026 it had 47 and expected more than 200 by the end of 2026, with every aircraft, including the older 737-700s, by fall 2027. Free for Rapid Rewards members via T-Mobile.",
    facts: [
      {
        // The type is not in this source — Upgraded Points names the tail and
        // never writes "737" — so it moved to the Simple Flying fact below,
        // which does. Southwest's fleet being all-737 is true and irrelevant:
        // a claim is sourced by the page it cites, not by common knowledge.
        fact: "Southwest's first Starlink-equipped aircraft, N8543Z, carried passengers on June 22, 2026 (Dallas to Albuquerque), the first of more than 300 aircraft Southwest then aimed to equip by the end of 2026. Southwest has over 800 aircraft in its fleet and says it eventually plans to bring Starlink to all of them, though no timeline has been given for the full rollout.",
        asOf: "2026-06-22",
        source: {
          label: "Upgraded Points",
          url: "https://upgradedpoints.com/news/southwest-airlines-first-starlink-equipped-flight/",
        },
        superseded: true,
        replacedBy: {
          asOf: "2026-10-15",
          opens: "Southwest Airlines expects to install Starlink on every aircraft",
        },
      },
      {
        fact: "Southwest's first Starlink service was flown by a Boeing 737. Wi-Fi is free for Rapid Rewards members under Southwest's T-Mobile partnership ($8 per device per flight otherwise). Aircraft not yet retrofitted keep Southwest's older Wi-Fi providers, Viasat and Anuvu.",
        asOf: "2026-06-23",
        source: {
          label: "Simple Flying",
          url: "https://simpleflying.com/southwest-first-starlink-wifi-flight-300-jets-2026/",
          by: "report",
        },
      },
      {
        // Why "300+" is not a step toward the whole fleet: the Viasat-equipped
        // half of the fleet is out of scope, which is the part the roster's
        // old unsourced "has NOT committed its full fleet" line was reaching for.
        fact: "William Blair analysts reported that Viasat confirmed Southwest will not install Starlink on its Viasat-equipped aircraft: Starlink replaces the Anuvu system on older jets, while new 737 MAX deliveries continue to have Viasat's system line-fit.",
        asOf: "2026-02-12",
        source: {
          label: "Via Satellite",
          url: "https://www.satellitetoday.com/mobility/2026/02/12/southwest-airlines-plans-to-put-starlink-on-more-than-300-aircraft/",
        },
        superseded: true,
        replacedBy: {
          asOf: "2026-10-15",
          opens: "Southwest Airlines expects to install Starlink on every aircraft",
        },
      },
      {
        fact: "Southwest Airlines expects to install Starlink on every aircraft by fall 2027, including its older Boeing 737-700s, replacing its Anuvu and Viasat Wi-Fi. COO Andrew Watterson said on October 15, 2026 that 47 aircraft had Starlink, with 70 then expected by the end of October 2026 and more than 200 by the end of 2026.",
        asOf: "2026-10-15",
        goals: [
          {
            by: "2026-10-31",
            since: "Southwest said on December 2, 2026 that 100 aircraft had Starlink.",
          },
          {
            by: "2026-12-31",
            since: "Southwest said on December 2, 2026 that 100 aircraft had Starlink.",
          },
          { by: "2027-12-20" },
        ],
        statedCount: {
          count: 47,
          counts: "aircraft",
          by: "report",
        },
        source: {
          label: "CAPA, reporting Aviation Week",
          url: "https://centreforaviation.com/news/southwest-airlines-to-complete-starlink-wifi-installation-by-autumn-2027-1376299",
        },
      },
      {
        fact: "Southwest said on December 2, 2026 that it had rolled out Starlink to 100 aircraft, with plans to equip its entire fleet in fall 2027.",
        asOf: "2026-12-02",
        goals: [{ by: "2027-12-20" }],
        statedCount: {
          count: 100,
          counts: "aircraft",
          by: "airline",
        },
        source: {
          label: "Southwest Airlines (LinkedIn)",
          url: "https://www.linkedin.com/posts/southwest-airlines_achievement-unlocked-100-starlink-equipped-activity-7533959714813009920-TMdH",
          by: "airline",
        },
      },
      {
        // The date in Southwest's own words; the release gives no count. Its
        // November 12, 2026 release on a gaming flight repeats "fall 2027" and
        // adds only that Southwest expects to be the first major U.S. airline
        // to equip its whole fleet: no fact for this page, so it is not held.
        fact: "Southwest said in its third-quarter 2026 results that it continued installing Starlink across all aircraft, with fleet-wide installation expected to be complete in fall 2027.",
        asOf: "2026-10-21",
        goals: [{ by: "2027-12-20" }],
        source: {
          label: "Southwest Airlines (Q3 2026 results)",
          url: "https://investors.southwest.com/news-events/press-releases/detail/1947/southwest-airlines-reports-third-quarter-2026-results-record-revenue-performance-drives-year-over-year-margin-expansion",
          by: "airline",
        },
      },
    ],
    // The help page draws its text in the browser. The flight lookup's answer
    // for a WN number quotes the same page (untracked-airline.ts).
    flyerCheck: {
      text: 'Before you fly, Southwest says a trip viewed in the Southwest app shows "WiFi Powered by Starlink", and that all flights are subject to last-minute aircraft changes. On board, SouthwestWiFi.com shows messaging about WiFi powered by Starlink before you connect. On aircraft with Starlink there is no entertainment through Southwest\'s onboard portal: you stream from your own services.',
      accessed: "2026-12-01",
      source: {
        // Southwest's own name for it, and the address its older "/s/"
        // spelling redirects to.
        label: "Southwest Help Center",
        url: "https://support.southwest.com/helpcenter/article/starlink-wifi",
      },
    },
  },

  {
    slug: "korean-air",
    name: "Korean Air & Asiana Airlines",
    shortName: "Korean Air",
    iata: "KE",
    status: "installing",
    statusLabel: "Installing",
    // Asiana only: Jin Air, Air Busan and Air Seoul have their own entry
    // (jin-air), dated by Korean Air's December 5, 2025 release.
    summary:
      "Korean Air began free Starlink on September 15, 2026. On December 10, 2026 it counted 55 aircraft with it, 30 at Korean Air and 25 at Asiana Airlines. On December 21, 2026 it said more than 60 of about 180 due to get it had been fitted, as Korea Economic TV reported; its goal was to finish fitting most of them by the first half of 2027. Asiana became part of Korean Air on December 17, 2026, and its flights now carry Korean Air numbers.",
    // Korean Air's own words only: nothing held says how Asiana's portal works.
    flyerCheck: {
      text: "On a Korean Air aircraft with Starlink, you join the cabin network (wifi.koreanair.com) and the Korean Air Wi-Fi portal lets you on once you enter the name and seat number on your boarding pass and watch an advert. A Korean Air aircraft not yet converted keeps the airline's older paid Wi-Fi for the time being.",
      asOf: "2026-09-11",
      source: {
        label: "Korean Air newsroom (in Korean)",
        url: "https://news.koreanair.com/%eb%8c%80%ed%95%9c%ed%95%ad%ea%b3%b5-9%ec%9b%94-15%ec%9d%bc%eb%b6%80%ed%84%b0-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%ac-%ea%b8%b0%eb%b0%98-%ea%b8%b0%eb%82%b4-%ec%99%80%ec%9d%b4%ed%8c%8c%ec%9d%b4-%ec%84%9c/",
      },
    },
    aliases: ["asiana", "asiana-airlines"],
    brandCodes: { OZ: { name: "Asiana Airlines", alias: "asiana" } },
    facts: [
      {
        // Korean Air and Asiana's first word on order, in Korean Air's own
        // newsroom: "대한항공과 아시아나항공은 장거리 운항 기종인 보잉 777-300ER,
        // 에어버스 A350-900 항공기에 해당 시스템을 우선 적용할 방침이다." The
        // release's "all aircraft by the end of 2027" is left out: the airline's
        // later words say "most" (below).
        fact: "Korean Air and Asiana said they would fit their long-haul Boeing 777-300ER and Airbus A350-900 aircraft with Starlink first.",
        asOf: "2025-12-05",
        source: {
          label: "Korean Air newsroom (in Korean)",
          url: "https://news.koreanair.com/%ed%95%9c%ec%a7%84%ea%b7%b8%eb%a3%b9-%ec%86%8c%ec%86%8d-5%ea%b0%9c-%ed%95%ad%ea%b3%b5%ec%82%ac-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%acstarlink-%eb%8f%84%ec%9e%85%ed%95%9c%eb%8b%a4/",
          by: "airline",
        },
      },
      {
        // Korean Air's own release, four days before the service began: "개조를
        // 마친 에어버스 A350-900 3대, 보잉 777-300ER 1대 등 총 4대에서 서비스할
        // 예정이다. 이들 항공기는 미주·유럽·동남아 등 중장거리 노선에 우선
        // 투입되며, 일부 단거리 노선에도 배치된다. 대한항공은 2027년 말까지 운항
        // 중인 대부분의 자사 항공기로 해당 서비스를 확대 적용할 계획이다."
        // That target, most of its own aircraft by the end of 2027, is left
        // out of the fact: Korean Air's October 26 words below give a later
        // one (most aircraft, Asiana's included, by the first half of 2027),
        // and the page gives one current target.
        // On joining: "탑승권에 기재된 승객 이름과 좌석번호를 입력하고 광고를
        // 시청하면 접속이 완료된다. 별도의 회원가입 절차는 없다." The free-terms
        // row for Korean Air restates this sentence.
        fact: "Korean Air said its free Starlink Wi-Fi would begin on September 15, 2026 on four converted aircraft, three Airbus A350-900s and one Boeing 777-300ER, flying medium- and long-haul routes to the Americas, Europe and Southeast Asia first, and some short-haul routes too. The service is free in every cabin class with no separate sign-up: the Korean Air Wi-Fi portal asks for the passenger name and seat number on the boarding pass and shows an advert.",
        asOf: "2026-09-11",
        brands: ["KE"],
        source: {
          label: "Korean Air newsroom (in Korean)",
          url: "https://news.koreanair.com/%eb%8c%80%ed%95%9c%ed%95%ad%ea%b3%b5-9%ec%9b%94-15%ec%9d%bc%eb%b6%80%ed%84%b0-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%ac-%ea%b8%b0%eb%b0%98-%ea%b8%b0%eb%82%b4-%ec%99%80%ec%9d%b4%ed%8c%8c%ec%9d%b4-%ec%84%9c/",
          by: "airline",
        },
      },
      {
        // Kept for /timeline. Korean Air's own release of September 11 says
        // "most" of its own aircraft and names some short-haul routes.
        // Written the day before the start, so it can say only what was planned.
        fact: "Korean Air was to turn on free Starlink Wi-Fi as of September 15, 2026, initially on four widebody aircraft (three Airbus A350-900s and one Boeing 777-300ER) deployed on medium and long haul routes across the Americas, Europe, and Southeast Asia, with all Korean Air and ex-Asiana planes planned to have the service by the end of 2027.",
        asOf: "2026-09-14",
        brands: ["KE"],
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/korean-air-free-starlink-wi-fi/",
          by: "report",
        },
        superseded: true,
        replacedBy: { asOf: "2026-10-26", opens: "Korean Air says its goal" },
      },
      {
        // The last sentence is the writer's own advice, attributed to nobody:
        // "expect the LEO-class speeds [...] with the usual onboard portal flow
        // rather than a separate membership signup." Held as the writer's.
        // Nothing held gives Asiana's own words on joining.
        fact: "Asiana's day-one Starlink fleet is nine Airbus A350-900s and one A330-300, mainly on medium- and long-haul routes to the Americas, Europe, and Southeast Asia, with free access across all cabin classes. The report's writer tells travellers to expect the usual onboard portal flow rather than a separate membership signup, and does not say that Asiana said so.",
        asOf: "2026-09-15",
        brands: ["OZ"],
        source: {
          label: "TeslaNorth",
          url: "https://teslanorth.com/2026/09/15/asiana-airlines-starlink-free-wifi-onboard/",
          by: "report",
        },
      },
      {
        // Korean Air's own newsroom, an interview piece, in Korean: "향후
        // 아시아나항공 기재를 포함해 2027년 상반기까지 대부분의 항공기에 장착을
        // 완료한다는 목표를 갖고 있다."
        // "Most" (대부분), not all: the September report above says all by
        // the end of 2027, and the airline's later words do not repeat that.
        // The article's own count is older than the November one below.
        // Said again on December 10, in the report cited for the 55 below.
        fact: "Korean Air says its goal is to finish fitting most aircraft, Asiana's included, by the first half of 2027.",
        asOf: "2026-10-26",
        goals: [{ by: "2027-06-30" }],
        source: {
          label: "Korean Air newsroom (interview, in Korean)",
          url: "https://news.koreanair.com/%ec%9d%b8%ed%84%b0%eb%b7%b0-%eb%8c%80%ed%95%9c%ed%95%ad%ea%b3%b5%ec%9d%98-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%ac-%ea%b8%b0%eb%b0%98-%ea%b8%b0%eb%82%b4-%ec%99%80%ec%9d%b4%ed%8c%8c%ec%9d%b4%eb%8a%94/",
          by: "airline",
        },
      },
      {
        // The same interview: "공식 서비스 개시 불과 한 달 열흘 만에 항공기
        // 15대에 관련 장비 장착을 완료했다." and "국내선은 물론 해외
        // 단·중·장거리 노선에 골고루 투입해". It does not say whether Asiana's
        // aircraft are among the 15, so the fact speaks for no one brand.
        fact: "Korean Air said equipment had been fitted on 15 aircraft a month and ten days after the service began, at two to three days of work per aircraft on average, and that fitted aircraft would fly domestic routes as well as short-, medium- and long-haul international ones.",
        asOf: "2026-10-26",
        // Korean Air's own count, with no `of`: the interview does not say
        // whether Asiana's aircraft are among the 15.
        statedCount: {
          count: 15,
          counts: "aircraft",
          by: "airline",
        },
        source: {
          label: "Korean Air newsroom (interview, in Korean)",
          url: "https://news.koreanair.com/%ec%9d%b8%ed%84%b0%eb%b7%b0-%eb%8c%80%ed%95%9c%ed%95%ad%ea%b3%b5%ec%9d%98-%ec%8a%a4%ed%83%80%eb%a7%81%ed%81%ac-%ea%b8%b0%eb%b0%98-%ea%b8%b0%eb%82%b4-%ec%99%80%ec%9d%b4%ed%8c%8c%ec%9d%b4%eb%8a%94/",
          by: "airline",
        },
      },
      {
        // The releases name Europe among the first routes and say nothing of
        // where the service stops. China is the writer's own reason, so it is
        // told as theirs: our sources disagree on it, airline by airline
        // (utils/no-starlink-airspace.ts).
        fact: 'On a Korean Air flight from Seoul to London, Starlink dropped off about 30 minutes after takeoff and came back some five hours later, on entering Kazakh airspace, a Head for Points writer on board reported. The writer put this down to China, saying that Starlink has no permit there and must be switched off, and that virtually all of Korean Air\'s European services "skirt northern China".',
        asOf: "2026-11-22",
        sideNote: true,
        brands: ["KE"],
        source: {
          label: "Head for Points",
          url: "https://www.headforpoints.com/2026/11/22/starlink-in-flight-wifi-is-amazing-until-you-fly-over-china-or-india/",
          by: "report",
        },
      },
      {
        fact: "Korean Air and Asiana have expanded free Starlink from 14 to 42 aircraft, 20.2% of their combined fleet of 208.",
        accessed: "2026-11-17",
        superseded: true,
        replacedBy: { asOf: "2026-12-10", opens: "Korean Air said on December 10, 2026" },
        source: {
          label: "Aju Press",
          url: "https://www.ajupress.com/view/20261117160470611",
        },
      },
      {
        // In Korean: "아시아나항공을 포함해 총 55대의 항공기에서 운영 중이라고
        // 밝혔다", then each airline's aircraft by type.
        fact: "Korean Air said on December 10, 2026 that its Starlink Wi-Fi was running on 55 aircraft, Asiana's included: 30 at Korean Air (21 Boeing 777-300ERs, two 737-800s, three Airbus A350-900s and four A330-300s) and 25 at Asiana Airlines (14 A350-900s and 11 A330-300s).",
        asOf: "2026-12-10",
        statedCount: {
          count: 55,
          counts: "aircraft",
          by: "report",
          of: "group",
        },
        source: {
          label: "Sisa Magazine (in Korean)",
          url: "https://www.sisamagazine.co.kr/article/1000000001506",
          by: "report",
        },
      },
      {
        // Korean Air's release: "이날부터 기존 아시아나항공 항공편(OZ)은
        // 대한항공 항공편(KE)으로 모두 변경된다" and "스타링크 기반 기내
        // 와이파이는 통합 항공사 출범 이후 더 많은 항공기에서 이용할 수 있다".
        // Held for Asiana's code, so that a lookup under OZ says it first.
        // Asiana's own Wi-Fi page, which this entry cited for 14 A350s and
        // seven A330s, went with its site.
        fact: "Asiana Airlines became part of Korean Air on December 17, 2026, and from that day its flights carry Korean Air (KE) numbers. Korean Air said its Starlink Wi-Fi would be on more aircraft after the merger.",
        asOf: "2026-12-17",
        brands: ["OZ"],
        source: {
          label: "Korean Air newsroom (in Korean)",
          url: "https://news.koreanair.com/2026%eb%85%84-12%ec%9b%94-17%ec%9d%bc-%ed%86%b5%ed%95%a9-%eb%8c%80%ed%95%9c%ed%95%ad%ea%b3%b5-%ec%b6%9c%eb%b2%94-%eb%8c%80%ed%95%9c%eb%af%bc%ea%b5%ad-%ed%95%ad%ea%b3%b5%ec%82%b0%ec%97%85/",
          by: "airline",
        },
      },
      {
        // In Korean, on December 22: "21일 대한항공에 따르면 현재 스타링크 장착
        // 대상 항공기 180여 대 가운데 60여 대가 장착을 마쳤다." Rounded, and of
        // aircraft fitted, so it is no count for the chart: the 55 above stays
        // the last exact one. Korean Air's alone, as Asiana was part of it by then.
        fact: "More than 60 of about 180 aircraft due to get Starlink had been fitted with it, according to Korean Air on December 21, 2026, Korea Economic TV reported. Korean Air plans to extend it to most of those aircraft by the first half of 2027.",
        asOf: "2026-12-21",
        brands: ["KE"],
        goals: [{ by: "2027-06-30" }],
        source: {
          label: "Korea Economic TV (in Korean)",
          url: "https://www.wowtv.co.kr/NewsCenter/News/Read?articleId=A202612220115",
          by: "report",
        },
      },
      {
        // Held for the free-terms row, which restates it. The merger itself is
        // told above, in Korean Air's own words.
        fact: "Aircraft still waiting for Starlink keep their existing paid Wi-Fi for now, where they have it, APEX reported on December 18, 2026 after Korean Air completed its integration with Asiana Airlines.",
        asOf: "2026-12-18",
        brands: ["KE"],
        source: {
          label: "APEX",
          url: "https://apex.aero/articles/korean-air-to-unify-passenger-experience-following-asiana-integration/",
          by: "report",
        },
      },
    ],
  },
  {
    slug: "gulf-air",
    name: "Gulf Air",
    shortName: "Gulf Air",
    iata: "GF",
    status: "installing",
    statusLabel: "Six aircraft reported",
    // The six is TradeArabia's report, not a page of Gulf Air's own: its press
    // page turns automated clients away. So the count is worded as a report
    // everywhere it shows, and carries no officialFleetCount.
    // The headline once ended "— Six Aircraft Reported in September 2026":
    // four lines on a phone, straight above the figure that says the same
    // with its date and source. The page's <title> was already cut there.
    headline: "Does Gulf Air Have Starlink? Rolling Out",
    summary:
      "Six Starlink aircraft as of September 3, 2026, as reported by TradeArabia after five more Airbus A320neo family aircraft were fitted; the first entered service on May 12, 2026, free in all cabins. In an interview reported in July 2026 its chief executive expected 16 aircraft before the end of 2026, with the Boeing 787 fleet to follow pending certification in 2027. Gulf Air plans Starlink across its entire fleet of roughly 45 aircraft.",
    facts: [
      {
        fact: "Gulf Air plans to introduce free Starlink Wi-Fi across its entire fleet, gate to gate and regardless of cabin or ticket type. The first Airbus A320-family aircraft was then expected to get the service as of mid-2026, and it was not then known how long fitting the entire fleet would take; the airline has roughly 45 aircraft, including Airbus A320-family and Boeing 787 planes.",
        asOf: "2026-01-28",
        goals: [
          {
            by: "2026-05-12",
            since:
              "Gulf Air commenced deployment of its first aircraft equipped with Starlink on May 12, 2026.",
          },
        ],
        source: {
          label: "One Mile at a Time",
          url: "https://onemileatatime.com/news/gulf-air-free-starlink-wi-fi/",
        },
      },
      {
        fact: "Gulf Air commenced deployment of its first aircraft equipped with Starlink inflight Wi-Fi on May 12, 2026, available to passengers in all cabin classes for free.",
        asOf: "2026-05-12",
        source: {
          label: "CAPA — Centre for Aviation",
          url: "https://centreforaviation.com/news/gulf-air-launches-first-aircraft-equipped-with-starlink-1359284",
          by: "report",
        },
      },
      {
        // An interview piece, dated by its byline, "7/20/26". The only held
        // statement that tells the 787s from the rest, and a target, not a count.
        fact: "Gulf Air chief executive Martin Gauss expected, in an interview reported on July 20, 2026, 16 aircraft to be equipped with Starlink before the end of 2026, with the Boeing 787 fleet to follow pending certification in 2027.",
        asOf: "2026-07-20",
        goals: [
          {
            by: "2026-12-31",
            since: "TradeArabia reported six Starlink-equipped aircraft on September 3, 2026.",
          },
          { by: "2027-12-31" },
        ],
        source: {
          label: "Airways Magazine",
          url: "https://airwaysmag.com/new-post/gulf-air-eyes-premium-economy-starlink-narrowbody-fleet-shift",
          by: "report",
        },
      },
      {
        // Dated by the dateline a reader sees, "Thu, 03 Sep 2026". The <time>
        // element around it carries a template's datetime="2018-03-09", which
        // verify-citations sets aside in favour of the element's own text.
        fact: "TradeArabia reported on September 3, 2026 that Gulf Air has six Starlink-equipped aircraft after fitting five more Airbus A320neo family aircraft, with 75% of its A320neo fleet now fitted. Gulf Air said it would continue the phased installation of Starlink across its fleet in the months from September 2026.",
        asOf: "2026-09-03",
        statedCount: {
          count: 6,
          counts: "aircraft",
          by: "report",
        },
        source: {
          label: "TradeArabia",
          url: "https://tradearabia.com/News/467516/Gulf-Air-equips-75pc-of-A320neo-fleet-with-Starlink-connectivity",
          secondHand: true,
          by: "report",
        },
      },
    ],
  },
  {
    // Small on purpose: nobody reports how many of its aircraft have Starlink
    // today, so the entry names the one aircraft type and route Air Inuit does.
    slug: "air-inuit",
    name: "Air Inuit",
    shortName: "Air Inuit",
    iata: "3H",
    status: "installing",
    statusLabel: "On its 737-800 combi, Montréal–Kuujjuaq",
    headline: "Does Air Inuit Have Starlink? On Its 737-800 Combi, Montréal to Kuujjuaq",
    title: "Does Air Inuit Have Starlink? On Its 737-800 Combi",
    summary:
      "Air Inuit offers free Starlink Wi-Fi on its Boeing 737-800 combi, which carries passengers and freight, between Montréal and Kuujjuaq. The airline said on January 21, 2026 that it was on no other aircraft type yet. It hasn't said how many of its aircraft have it now.",
    facts: [
      {
        // "currently available exclusively on the 737-800NG combi".
        fact: "Air Inuit said passengers between Montréal and Kuujjuaq on its newest aircraft, a Boeing 737-800NG combi with a Starlink antenna, could now use free high-speed Wi-Fi during the flight. It was then only on the 737-800NG combi.",
        asOf: "2026-01-21",
        source: {
          label: "Air Inuit",
          url: "https://www.airinuit.com/en/news/air-inuit-introduces-free-high-speed-wi-fi-onboard-its-737-800ng-combi",
          by: "airline",
        },
      },
      {
        fact: "Air Inuit, owned by the Inuit of Nunavik, said Transport Canada had certified its first 737-800NG combi, for its Montréal–Kuujjuaq route. The aircraft has 90 passenger seats behind a forward cargo compartment, and in-flight Wi-Fi powered by Starlink.",
        asOf: "2026-01-12",
        source: {
          label: "Air Inuit press release",
          url: "https://www.airinuit.com/en/press/world-s-first-737-800ng-combi-goes-into-service-for-air-inuit",
          by: "airline",
        },
      },
      {
        fact: "Air Inuit's in-flight entertainment page offers passengers a free high-speed internet connection on its 737-800NG flights on the Montréal–Kuujjuaq route. The page doesn't name Starlink.",
        accessed: "2027-01-01",
        source: {
          label: "Air Inuit (in-flight entertainment page)",
          url: "https://www.airinuit.com/en/manage/on-board/in-flight-entertainment",
          by: "airline",
        },
      },
    ],
  },

  // ── Complete (content-level) ───────────────────────────────────────────────
  {
    slug: "zipair",
    name: "ZIPAIR",
    shortName: "ZIPAIR",
    iata: "ZG",
    status: "complete",
    // Finished for the eight 787s it flew in May 2026, and only for them: a
    // newer one, JA852J, went into service in November with its Starlink
    // waiting for a certification (the two newest facts below). Not
    // "Installing": nothing is reported as being fitted, and new aircraft are
    // handed over with the system on board (Aviation Wire, October 12, 2026).
    statusLabel: "Complete (first eight 787s)",
    headline: "Does ZIPAIR Have Starlink? Yes, on Most of Its 787s",
    summary:
      "ZIPAIR's first eight Boeing 787s have Starlink, by its May 2026 announcement; a newer one, JA852J, may not. ZIPAIR said on November 5, 2026 that it expected no in-flight internet on JA852J until a delayed Starlink certification was granted, and the aircraft began flying on November 27, 2026. Free in every cabin.",
    facts: [
      {
        // The March source is a forecast ("will be completed"), so it cannot
        // carry the completion claim — that rests on the CEO fact below.
        fact: "ZIPAIR began Starlink installation across its Boeing 787 fleet in early February 2026, with completion then planned by spring 2026, free of charge for all passengers, and set to make ZIPAIR the first airline in Asia to operate a fully Starlink-enabled fleet.",
        asOf: "2026-03-02",
        goals: [
          {
            by: "2026-05-08",
            since:
              "ZIPAIR announced on May 8, 2026 that it had finished fitting Starlink to all 8 of its Boeing 787-8 aircraft.",
          },
        ],
        source: {
          label: "Future Travel Experience",
          url: "https://www.futuretravelexperience.com/2026/03/zipair-enhancing-cx-with-free-high-speed-starlink-connectivity-across-its-boeing-787-fleet/",
        },
      },
      {
        // ZIPAIR's own notice of this day sits on zipair.net, which refuses
        // automated readers, so the announcement is held as Aviation Wire's
        // report of it (in Japanese: "全8機への…搭載を完了したと発表した",
        // "5日に全機完了した").
        fact: "ZIPAIR announced that it had finished fitting Starlink to all 8 of its Boeing 787-8 aircraft, the work having been completed three days earlier.",
        asOf: "2026-05-08",
        source: {
          label: "Aviation Wire",
          url: "https://www.aviationwire.jp/archives/343142",
          by: "report",
        },
      },
      {
        fact: "ZIPAIR CEO Yasuhiro Fukada said the airline completed Starlink installation across its entire fleet of eight Boeing 787s, giving passengers in all cabin classes free high-speed Wi-Fi.",
        asOf: "2026-07-29",
        // No `whole`: "its entire fleet" was so in July, and a newer aircraft
        // has joined since.
        statedCount: {
          count: 8,
          counts: "Boeing 787s",
          by: "report",
        },
        source: {
          label: "CAPA — Centre for Aviation",
          url: "https://centreforaviation.com/news/zipair-ceo-we-completed-installation-of-starlink-inflight-connectivity-on-entire-fleet-1367868",
          by: "report",
        },
      },
      {
        // zipair.net refuses automated readers, so ZIPAIR's notice is held as
        // reported the same day (in Japanese: "認証取得までの間は機内インター
        // ネットサービスが利用できない見込み", and no effect on "現在運用中の
        // 既存機").
        fact: "ZIPAIR said that a new Boeing 787, registered JA852J and planned for extra Tokyo Narita–Seoul Incheon flights from November 27, 2026, was expected to have no in-flight internet until a Starlink certification, delayed on the manufacturer's side, was granted. In-flight internet on the aircraft it already flew was not affected.",
        asOf: "2026-11-05",
        goals: [
          {
            by: "2026-11-27",
            since: "Aviation Wire reported that JA852J has flown since November 27, 2026.",
          },
        ],
        source: {
          label: "Sky-budget (Japanese)",
          url: "https://sky-budget.com/2026/11/05/zipair-increase-nrt-icn-nov2026/",
          by: "report",
        },
      },
      {
        // The page says "within this fiscal year"; Japan's ends on March 31.
        fact: "ZIPAIR's new Boeing 787-8, JA852J, was handed over on November 17, 2026 and has flown extra Narita–Seoul flights since November 27, 2026. The certification of its Starlink system was running late, and ZIPAIR had said on November 5 that it expected no service on it until that was granted. ZIPAIR planned to receive two new 787-8s by the end of March 2027, which would make a fleet of ten.",
        asOf: "2026-12-12",
        goals: [{ by: "2027-03-31" }],
        source: {
          label: "Aviation Wire (Japanese)",
          url: "https://www.aviationwire.jp/archives/356319",
          by: "report",
        },
      },
    ],
  },
  {
    slug: "jsx",
    name: "JSX",
    shortName: "JSX",
    iata: "XE",
    status: "complete",
    statusLabel: "Complete",
    summary:
      "JSX said in January 2026 that it had offered Starlink free on all flights since May 2023. Its ATR 42-600 turboprops had it on all their flights by April 2026. The Points Guy put its fleet at 56 Embraer ERJ jets and 4 ATRs in November 2026. In April 2022 it was the first air carrier to choose Starlink. Free with no login.",
    facts: [
      {
        // Was "first airline in the world to COMPLETE a Starlink rollout",
        // sourced to a Runway Girl page no client can open. No reachable source
        // states that. The joint JSX/SpaceX release's headline says "first air
        // carrier to adopt", but its text announces a selection: no JSX
        // aircraft flew with Starlink that day.
        fact: "JSX announced that it had selected Starlink for its Wi-Fi, the first air carrier to do so, with the service to be offered to all JSX customers at no charge and with no login required.",
        asOf: "2022-04-25",
        source: {
          label: "SpaceNews (JSX/SpaceX release)",
          url: "https://spacenews.com/hop-on-jet-service-jsx-becomes-the-first-air-carrier-to-adopt-revolutionary-starlink-high-speed-internet-service/",
          by: "report",
        },
      },
      {
        // JSX's description of itself ("About JSX") in a release on the
        // aircraft maker's site. On that day its two ATRs flew without
        // Starlink, which the same sentence says.
        fact: "JSX described itself as serving 29 airports with a fleet of 51 Embraer jets and 2 ATR turboprops, and said it has offered Starlink free of charge on all flights since May 2023, with Starlink on ATR flights then expected in spring 2026.",
        asOf: "2026-01-13",
        goals: [
          {
            by: "2026-04-27",
            since:
              "JSX said on April 27, 2026 that Starlink was on all flights of its ATR 42-600 turboprops.",
          },
        ],
        source: {
          label: "ATR press release (JSX's own description)",
          url: "https://www.atr-aircraft.com/presspost/jsx-starts-atr-public-charter-operations/",
          by: "report",
        },
      },
      {
        // JSX's certificate for more seats, not its Starlink: kept because
        // these flights would be the first that "all flights" was not said of.
        fact: "JSX bought New Pacific Airlines out of bankruptcy in August 2026, FlightGlobal reported. It plans to restart the airline to fly charters for JSX. That could allow 42 seats on Embraer ERJ-145s, which JSX flies with 30, and New Pacific plans to lease six in its first year. The report doesn't say whether those aircraft would have Wi-Fi.",
        asOf: "2026-11-23",
        sideNote: true,
        source: {
          label: "FlightGlobal",
          url: "https://www.flightglobal.com/airlines/2026/11/jsx-plans-to-restart-bankrupt-new-pacific-airlines/",
          by: "report",
        },
      },
      {
        // The report's own count, credited to no one. JSX's president told
        // AirlineGeeks (August 4, 2026) to expect 64 aircraft by the end of
        // 2026, four of them ATRs; no report says that it got there.
        fact: "JSX has a fleet of 56 ERJ-family jets and 4 ATR 42-600 turboprops, The Points Guy reported, naming Starlink Wi-Fi as part of the flight.",
        asOf: "2026-11-18",
        sideNote: true,
        source: {
          label: "The Points Guy",
          url: "https://thepointsguy.com/news/jsx-new-york-dallas-love-field",
          by: "report",
        },
      },
      {
        // jsx.com answers 503 to automated clients; this page carries the
        // announcement, CEO quote included. It names no fleet size.
        fact: "JSX rolled out Starlink across its fleet of ATR 42-600 turboprops, now available on all of their flights at no extra charge: customers connect by selecting the network name, without entering credit card details.",
        asOf: "2026-04-27",
        source: {
          label: "50skyshades (JSX release)",
          url: "https://50skyshades.com/news/airlines/jsx-becomes-first-to-offer-free-instant-access-starlink-wi-fi-across-its-atr-42-600-fleet",
          by: "report",
        },
      },
      {
        fact: "By May 2023 JSX had fully installed Starlink across its entire active fleet, then 40 Embraer jets, with complimentary connectivity on all flights. It is Starlink's global launch customer, under an agreement to outfit up to 100 aircraft.",
        asOf: "2023-05-08",
        source: {
          label: "Private Jet Card Comparisons",
          url: "https://privatejetcardcomparisons.com/2023/05/08/by-the-seat-private-jet-jsx-completes-starlink-wifi-installation/",
          by: "report",
        },
      },
    ],
  },
  {
    // Named with its city wherever a page names it alone: Aero K (RF) is a
    // Korean airline with no part in this.
    slug: "aero",
    name: "Aero (Los Angeles)",
    shortName: "Aero",
    iata: "5E",
    status: "complete",
    statusLabel: "Complete",
    headline: "Does Aero, the Los Angeles Jet Airline, Have Starlink? Yes, on All Flights",
    title: "Does Aero (Los Angeles) Have Starlink? Yes, on All Flights",
    summary:
      "Aero says free Starlink Wi-Fi is on all its flights. It sells private jet flights by the seat between Los Angeles and places such as New York, Aspen and Maui, and announced Starlink in November 2023.",
    facts: [
      {
        fact: "Aero says complimentary Starlink Wi-Fi is on all its flights, from the moment passengers step on board until they arrive.",
        accessed: "2027-01-01",
        source: {
          label: "Aero (Starlink page)",
          url: "https://aero.com/starlink",
          by: "airline",
        },
      },
      {
        fact: "Aero says it flies between private terminals in Los Angeles and destinations including New York City, Aspen and Maui. Its fleet page lists complimentary Starlink Wi-Fi, domestic and international, on its Gulfstream IV, ERJ 135 and Legacy 600 jets.",
        accessed: "2027-01-01",
        source: {
          label: "Aero (fleet page)",
          url: "https://aero.com/fleet",
          by: "airline",
        },
      },
      {
        fact: "Aero, which sells its flights by the seat, announced free Starlink Wi-Fi on all of them. Its chief executive spoke of equipping all of its ERJ-135s.",
        asOf: "2023-11-09",
        source: {
          label: "Private Jet Card Comparisons",
          url: "https://privatejetcardcomparisons.com/2023/11/09/by-the-seat-aero-adds-complimentary-starlink-wifi/",
          by: "report",
        },
      },
    ],
  },

  // ── Announced, no aircraft reported ────────────────────────────────────────────
  {
    slug: "flydubai",
    name: "flydubai",
    shortName: "flydubai",
    iata: "FZ",
    // `installing` since flydubai's December 22, 2026 release, the first to
    // speak of passengers with Starlink on "equipped aircraft". No source gives
    // a count or names an aircraft, so the headline, set by hand, says whose
    // word it is: the derived "Yes — Rollout Under Way" would say more.
    status: "installing",
    statusLabel: "On some aircraft, no count",
    headline: "Does flydubai Have Starlink? On Some Aircraft, flydubai Says — No Count Given",
    summary:
      "flydubai said on December 22, 2026 that its Starlink rollout was bringing free Wi-Fi to passengers on equipped aircraft; it named no aircraft and gave no count. On November 10, 2026 Emarat Al Youm reported that flydubai then expected nearly half its fleet of about 100 Boeing 737s to be fitted by the end of 2026, and the rest gradually after that.",
    facts: [
      {
        // One line of flydubai's review of its year: "Starlink Wi-Fi
        // progressively rolled out across the fleet, providing customers with
        // free, fast, and unlimited connectivity throughout their journey."
        fact: "Looking back on the year, flydubai said on December 29, 2026 that Starlink Wi-Fi had progressively rolled out across the fleet, free and unlimited for customers. It put its fleet at 100 Boeing 737s and gave no count of those with Starlink.",
        asOf: "2026-12-29",
        source: {
          label: "flydubai newsroom",
          url: "https://news.flydubai.com/flydubai-closes-2026-with-a-100-aircraft-fleet-and-629-new-colleagues-as-its-network-expands",
          by: "airline",
        },
      },
      {
        // "... with the rollout of Starlink across the flydubai fleet bringing
        // complimentary high-speed Wi-Fi to passengers travelling on equipped
        // aircraft."
        fact: "flydubai said on December 22, 2026 that the rollout of Starlink across its fleet is bringing complimentary high-speed Wi-Fi to passengers travelling on equipped aircraft. The release names no aircraft and gives no count.",
        asOf: "2026-12-22",
        source: {
          label: "flydubai newsroom",
          url: "https://news.flydubai.com/flydubai-spreads-festive-cheer-across-the-customer-journey",
          by: "airline",
        },
      },
      {
        // A spokesperson to the paper, in Arabic. Its headline makes the half
        // "50 aircraft"; the quoted words are "nearly half its fleet".
        fact: "A flydubai spokesperson told Emarat Al Youm, in a report of November 10, 2026, that fitting Starlink to its aircraft had begun, that the airline expected nearly half its fleet to have it by the end of 2026, and that the rest would follow gradually.",
        asOf: "2026-11-10",
        goals: [
          {
            by: "2026-12-31",
            since:
              "On December 29, 2026 flydubai said the rollout had progressed, and gave no count of aircraft with Starlink.",
          },
        ],
        source: {
          label: "Emarat Al Youm (in Arabic)",
          url: "https://www.emaratalyoum.com/business/local/2026-11-10-1.2101307",
          by: "report",
        },
      },
      {
        fact: "flydubai announced Starlink as its inflight connectivity partner at the Dubai Airshow on November 18, 2025, and said then that installation across 100 Boeing 737s would be rolled out during 2026.",
        asOf: "2025-11-18",
        superseded: true,
        replacedBy: { asOf: "2026-11-10", opens: "A flydubai spokesperson told Emarat Al Youm" },
        source: {
          label: "flydubai newsroom",
          url: "https://news.flydubai.com/flydubai-announces-starlink-as-its-inflight-connectivity-partner",
        },
      },
      {
        // One sentence in a release about new routes.
        fact: "flydubai said on November 20, 2026 that the rollout of Starlink across its fleet is underway, bringing complimentary high-speed Wi-Fi to customers. It gave no count of fitted aircraft.",
        asOf: "2026-11-20",
        superseded: true,
        replacedBy: { asOf: "2026-12-22", opens: "flydubai said on December 22, 2026" },
        source: {
          label: "flydubai newsroom",
          url: "https://news.flydubai.com/flydubai-adds-five-destinations-to-its-network-from-december",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "american",
    aliases: ["american-airlines"],
    name: "American Airlines",
    shortName: "American",
    titleName: "American Airlines",
    iata: "AA",
    status: "announced",
    statusLabel: "Announced, installs from early 2027",
    summary:
      "American announced on October 8, 2026 that it would bring Starlink to every mainline jet, more than 1,000 Airbus and Boeing aircraft, with installs to begin in early 2027. On October 22, 2026, its chief executive said it would move as fast as it could to get Starlink on its entire fleet of narrowbody and widebody aircraft \"over the next year or so\". The October 8 release didn't mention regional jets, and didn't say whether AAdvantage members' free Wi-Fi carries over to Starlink, Tesla North reported. In May 2026, American was reported as saying that Starlink would be free for them. Their free Wi-Fi today, sponsored by AT&T, is Viasat or Intelsat, on more than 900 aircraft.",
    facts: [
      {
        fact: "American will bring Starlink to all mainline aircraft, including Airbus narrowbodies and Boeing narrowbodies and widebodies, with installations beginning in early 2027. It plans to equip more than 1,000 mainline aircraft with Starlink's Performance Aero Terminal, which can deliver speeds of up to 1 Gbps per terminal.",
        asOf: "2026-10-08",
        // Installs "beginning in early 2027".
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "American Airlines newsroom",
          url: "https://news.aa.com/news/news-details/2026/Full-fleet-full-speed-full-connection-American-Airlines-will-bring-Starlink-to-every-mainline-jet-MKG-OB-10/default.aspx",
        },
      },
      {
        // Robert Isom, answering an analyst. The quoted words name no year, so
        // the sentence carries the day they were said on, and they are read late,
        // to the end of 2027. No start date and nothing on price, so the plan
        // above still leads a flight answer.
        fact: 'On American\'s October 22, 2026 earnings call, its chief executive said it would move as fast as it could to get Starlink installed on its entire fleet of narrowbody and widebody aircraft "over the next year or so".',
        asOf: "2026-10-22",
        sideNote: true,
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Stock Analysis (Q3 2026 earnings call transcript)",
          url: "https://stockanalysis.com/stocks/aal/transcripts/713928-q3-2026/",
          secondHand: true,
          by: "report",
        },
      },
      {
        // What the release leaves out, as a report of that day lists it: the
        // newsroom turns automated readers away. Kept after the plan itself,
        // which leads a flight answer on a tie of dates.
        fact: "American's release of October 8, 2026 gave no completion date, didn't mention American Eagle regional jets, and didn't say whether the free AAdvantage Wi-Fi sponsored by AT&T carries over to Starlink, Tesla North reported.",
        asOf: "2026-10-08",
        source: {
          label: "Tesla North",
          url: "https://teslanorth.com/2026/10/08/american-airlines-starlink-every-mainline-jet/",
          by: "report",
        },
      },
      {
        // Of the May plan, and only as reported. The October reports we read
        // call the price unstated, so no free-terms row rests on this.
        fact: "American said its Starlink service would be offered free to AAdvantage members, Aerospace Global News reported on May 27, 2026, after the airline announced Starlink for its Airbus narrowbodies.",
        asOf: "2026-05-27",
        source: {
          label: "Aerospace Global News",
          url: "https://aerospaceglobalnews.com/news/american-airlines-starlink-wifi-airbus-narrowbody-fleet/",
          by: "report",
        },
      },
      {
        // Re-sourced from Runway Girl (403s every client) to American's own
        // newsroom. The release makes no statement about what flies today, so
        // neither does this fact — the "not yet" answer is the Q1 2027 start.
        fact: "American announced the installation of Starlink on more than 500 narrowbody aircraft beginning in Q1 2027, updating the Wi-Fi offering on its fleet of more than 500 Airbus aircraft including new A321XLR and A321neo deliveries.",
        asOf: "2026-05-26",
        // Installs "beginning in Q1 2027".
        goals: [{ by: "2027-03-31" }],
        source: {
          label: "American Airlines newsroom",
          url: "https://news.aa.com/news/news-details/2026/American-to-install-Starlink-the-fastest-Wi-Fi-in-the-sky-MKG-OB-05/default.aspx",
        },
      },
      {
        // The release gives no percentage — the old "~90%" was derived, not
        // quoted. Its own figures are the count and the fleet-share wording.
        fact: "In January 2026 American began rolling out free inflight Wi-Fi for AAdvantage members, sponsored by AT&T and powered by Viasat and Intelsat: more than 900 mainline aircraft are equipped, covering 100% of its narrowbody and dual-class regional fleets.",
        asOf: "2026-01-06",
        source: {
          label: "American Airlines newsroom",
          url: "https://news.aa.com/news/news-details/2026/American-Airlines-launches-FREE-high-speed-Wi-Fi-sponsored-by-ATT-available-on-more-aircraft-than-any-other-carrier-in-the-world/default.aspx",
          mirror:
            "https://web.archive.org/web/20260805102424/https://news.aa.com/news/news-details/2026/American-Airlines-launches-FREE-high-speed-Wi-Fi-sponsored-by-ATT-available-on-more-aircraft-than-any-other-carrier-in-the-world/default.aspx",
        },
      },
    ],
  },
  {
    slug: "royal-air-maroc",
    name: "Royal Air Maroc",
    shortName: "Royal Air Maroc",
    iata: "AT",
    status: "announced",
    statusLabel: "Announced, installs from early 2027",
    summary:
      "Royal Air Maroc announced on October 7, 2026 that it would install Starlink gradually on 41 aircraft from early 2027, free for Safar Flyer members. Its Wi-Fi page says they are Boeing 737s and 787 Dreamliners.",
    facts: [
      {
        // The airline's press release of October 7, as Yabiladi reports it. It
        // named no aircraft types; the airline's Wi-Fi page does (next fact).
        fact: "Royal Air Maroc will gradually equip 41 of its aircraft with Starlink Wi-Fi starting in early 2027, offering free access to members of its Safar Flyer loyalty program. The airline says this makes it the first African airline to offer Starlink connectivity onboard.",
        asOf: "2026-10-07",
        // Installs "starting in early 2027".
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Yabiladi",
          url: "https://en.yabiladi.com/articles/details/204432/royal-maroc-introduce-free-starlink.html",
          by: "report",
        },
      },
      {
        fact: "Royal Air Maroc's Wi-Fi page says Starlink will come to 41 of its aircraft progressively, Boeing 737s and Boeing 787 Dreamliners, with the first installations in early 2027. It will be free for Safar Flyer members, with no time or data limit. Other passengers get no access, but joining is free, also from the on-board portal.",
        accessed: "2027-01-01",
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Royal Air Maroc",
          url: "https://www.royalairmaroc.com/connectivity",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "singapore",
    aliases: ["singapore-airlines"],
    name: "Singapore Airlines",
    shortName: "Singapore Airlines",
    iata: "SQ",
    status: "announced",
    statusLabel: "Announced, rollout from Q1 2027",
    summary:
      "Singapore Airlines confirmed on May 4, 2026 that it had chosen Starlink for its A350-900 long-haul/ULR and A380 fleets (roughly 53 aircraft), with the rollout to run from Q1 2027 through 2029. The 737/777/787 fleets are not included. Mainly Miles reported on October 22, 2026 that the A350s were expected to get Starlink with their cabin retrofit; the airline said on November 6, 2026 that the new cabins would be introduced from the second half of 2027. Mainly Miles also reported Starlink as free and unlimited in Suites, First and Business, for PPS Club members, and for KrisFlyer members in Premium Economy and Economy.",
    facts: [
      {
        fact: "Singapore Airlines selected Starlink for its A350-900 long-haul, A350-900 ULR, and A380 aircraft, with progressive rollout beginning in the first quarter of 2027 and expected to be completed by the end of 2029.",
        asOf: "2026-05-04",
        goals: [{ by: "2027-03-31" }, { by: "2029-12-31" }],
        source: {
          label: "Singapore Airlines press release",
          url: "https://www.singaporeair.com/en_UK/sg/corporate/newsroom/press-release/2026/april---june-2026/sia_starlink/",
        },
      },
      {
        fact: "The program covers roughly 53 aircraft; 737 MAX 8s, 777-300ERs, 787-10s, and medium-haul A350s are not part of the announced Starlink scope.",
        asOf: "2026-05-04",
        source: {
          label: "Mainly Miles",
          url: "https://mainlymiles.com/2026/05/04/singapore-airlines-confirms-starlink-as-its-new-wi-fi-provider/",
        },
      },
      {
        // The expectation is Mainly Miles' reading of the airline's KrisWorld
        // reveal, not a date the airline gave for Starlink on the A350s.
        fact: "Mainly Miles reported on October 22, 2026 that on Singapore Airlines' A350s, Starlink is expected to be installed alongside the cabin retrofit, so the first refitted aircraft should arrive with both the new KrisWorld system and the faster Wi-Fi; the A380, which gets no cabin retrofit, gets Starlink Wi-Fi from early 2027. It gave Starlink's pricing as free and unlimited for Suites, First and Business Class passengers and PPS Club members, with Premium Economy and Economy passengers needing to be KrisFlyer members.",
        asOf: "2026-10-22",
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Mainly Miles",
          url: "https://mainlymiles.com/2026/10/22/singapore-airlines-reveals-next-gen-krisworld-with-new-cabin-glimpses/",
          by: "report",
        },
      },
      {
        // The cabins' date, not Starlink's: the release names Starlink among
        // the upgrades and gives it no date of its own.
        fact: "Singapore Airlines said on November 6, 2026 that its new long-haul cabin products will be progressively introduced from the second half of 2027 on its 41 retrofitted Airbus A350-900 long-haul and ultra-long-range aircraft and its new Boeing 777-9s, as part of an upgrade that also includes Starlink high-speed connectivity.",
        asOf: "2026-11-06",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Future Travel Experience",
          url: "https://www.futuretravelexperience.com/2026/11/singapore-airlines-unveils-major-investment-in-next-generation-passenger-experience/",
          by: "report",
        },
      },
    ],
  },
  {
    slug: "el-al",
    name: "El Al Israel Airlines",
    shortName: "El Al",
    iata: "LY",
    status: "announced",
    statusLabel: "Announced, installs from 2027",
    summary:
      "El Al announced a Starlink agreement on June 15, 2026: installs were to start in 2027 on the 32 Boeing 737s, followed by six 777s and 17 Boeing 787s, with the rollout then due to be completed by 2029. Geektime reported on October 21, 2026 that El Al planned to fit the first aircraft in February 2027 and every aircraft then without internet by the end of 2027.",
    facts: [
      {
        // Efi Gotsman, El Al's head of innovation and marketing data, to the
        // site, in Hebrew. "This coming February" is 2027's; the year ends and
        // the middle of 2028 are named with their years.
        fact: "El Al's head of innovation and marketing data told Geektime that the airline would fit Starlink to its first aircraft in February 2027 and planned to have it on every aircraft then without internet by the end of 2027. The aircraft that carry Viasat today would be switched to Starlink between the start and the middle of 2028.",
        asOf: "2026-10-21",
        goals: [{ by: "2027-02-28" }, { by: "2027-12-31" }, { by: "2028-08-31" }],
        source: {
          label: "Geektime (in Hebrew)",
          url: "https://www.geektime.co.il/el-al-starlink-explained/",
          by: "report",
        },
      },
      {
        fact: "El Al signed an agreement with Starlink to introduce free onboard connectivity in phases rather than through a rapid fleetwide installation: it plans to begin with its fleet of 32 Boeing 737s in 2027, followed by its six Boeing 777s and 17 Boeing 787s, and expects the retrofit program to be completed by 2029.",
        asOf: "2026-06-15",
        // The 737s "in 2027"; the retrofit "by 2029".
        goals: [{ by: "2027-12-31" }, { by: "2029-12-31" }],
        source: {
          label: "Air Data News",
          url: "https://www.airdatanews.com/el-al-signs-starlink-agreement-to-introduce-onboard-internet/",
        },
      },
      {
        fact: "El Al's report for the second quarter of 2026 says its agreement with Starlink is to provide internet to its customers free of charge, subject to terms and conditions, with installation to begin gradually in 2027.",
        asOf: "2026-08-05",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "El Al (Q2 2026 report)",
          url: "https://ir.elal.com/media/jkwb4iwj/financial-statements-q2-2026-en.pdf",
          by: "airline",
        },
      },
    ],
  },
  {
    // Vietjet's own newsroom page is a script app; its text is the airline's
    // CMS post for the same slug, read on November 30, 2026. The release
    // names no date for the first installation; the airline gave one in October.
    slug: "vietjet",
    name: "Vietjet",
    shortName: "Vietjet",
    iata: "VJ",
    status: "announced",
    statusLabel: "Announced, aiming for early 2027",
    summary:
      "Vietjet signed an agreement with Starlink on September 23, 2026 for free Wi-Fi on Vietjet flights, installed first on 120 aircraft (100 Airbus A321s and Boeing 737s, 20 Airbus A330s), and said it planned to equip all future deliveries. In a report of October 14, 2026, it said that none of its aircraft had the service yet and that it was aiming for a launch in early 2027. Tuổi Trẻ reported on December 19, 2026 that the airline was working with the aviation authorities and its service provider on the Wi-Fi.",
    aliases: ["vietjet-air"],
    facts: [
      {
        // It gives no date, so it never leads a flight answer: that keeps the
        // October word, with no aircraft fitted and the early 2027 aim.
        fact: "Vietjet was working with the aviation authorities and its service provider to bring in the Starlink Wi-Fi, Tuổi Trẻ reported on December 19, 2026. The report gave no launch date.",
        asOf: "2026-12-19",
        sideNote: true,
        source: {
          label: "Tuổi Trẻ (in Vietnamese)",
          url: "https://tuoitre.vn/vietjet-don-14-tau-bay-trong-14-ngay-sap-mo-wifi-starlink-mien-phi-100261219175734685.htm",
          by: "report",
        },
      },
      {
        fact: "A Vietjet representative said, in a DTiNews report of October 14, 2026, that satellite internet had not yet been introduced on any of its aircraft: the airline was completing legal and technical procedures, with a launch targeted for early 2027.",
        asOf: "2026-10-14",
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "DTiNews (Dân trí)",
          url: "https://dtinews.dantri.com.vn/vietnam-today/vietnamese-airlines-cite-hurdles-to-satellite-internet-on-flights-20261014200104987.htm",
          by: "report",
        },
      },
      {
        fact: "Vietjet signed a strategic partnership agreement with Starlink on September 23, 2026 to provide passengers with free, high-speed Wi-Fi on Vietjet flights. In the initial phase Starlink will be installed on 120 Vietjet aircraft, including 100 Airbus A321/Boeing 737 aircraft and 20 Airbus A330 aircraft, and Vietjet plans to equip all future aircraft deliveries. The release gives no date for the first installation.",
        asOf: "2026-09-23",
        source: {
          label: "Vietjet news",
          url: "https://www.vietjetair.com/en/pages/news-1697697232035/vietjet-signs-agreement-with-starlink-to-bring-high-speed-internet-to-flights-across-its-global-network-1790214783295",
          by: "airline",
        },
      },
    ],
  },
  {
    // Hanjin Group's three low-cost airlines. Korean Air's own release names
    // all three, so they are held here and not left to the single report the
    // korean-air entry once had. Jin Air started free Starlink on December 2,
    // 2026, as Korean papers report its statement of that day (jinair.com
    // turns automated readers away, so its own release is not cited). Nothing
    // read names an aircraft of Air Busan or Air Seoul fitted or flying. The
    // Korean Air release's end-of-2027 finish is said of Korean Air and Asiana
    // ("양사"); Jin Air's own end-of-2027 is its December 2 statement's.
    slug: "jin-air",
    name: "Jin Air, Air Busan & Air Seoul",
    shortName: "Jin Air",
    iata: "LJ",
    status: "installing",
    statusLabel: "Flying at Jin Air",
    summary:
      "Jin Air said on December 2, 2026 that it was starting free Starlink Wi-Fi on seven Boeing 737-8s and plans to have it on its whole fleet by the end of 2027. Korean Air said on December 5, 2025 that its sister airlines Air Busan and Air Seoul would get Starlink too; we hold no report of either flying with it.",
    aliases: ["air-busan", "air-seoul"],
    // Neither has announced anything itself: the words held for both are
    // Korean Air's release and a newspaper's report, so the plan is called
    // their group's.
    brandCodes: {
      BX: {
        name: "Air Busan",
        alias: "air-busan",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
        groupFact: HANJIN_GROUP_RELEASE,
      },
      RS: {
        name: "Air Seoul",
        alias: "air-seoul",
        standing: { status: "announced", statusLabel: "Announced" },
        namedByGroup: true,
        groupFact: HANJIN_GROUP_RELEASE,
      },
    },
    facts: [
      {
        // The report's: "진에어는 B737-8 기종 7대를 대상으로 스타링크 무료 기내
        // 와이파이 서비스를 시작한다고 2일 밝혔다. 이후 서비스 제공 항공기를
        // 순차적으로 확대해 2027년 말까지 전 기재에 적용할 방침이다." and
        // "인터넷을 활용한 음성·영상 통화는 제한된다."
        fact: "Jin Air said on December 2, 2026 that it was starting free Starlink in-flight Wi-Fi on seven Boeing 737-8 aircraft, the first Korean low-cost airline to offer it, and that it plans to add aircraft in sequence until the whole fleet has it by the end of 2027. Voice and video calls over the internet are restricted.",
        asOf: "2026-12-02",
        goals: [{ by: "2027-12-31" }],
        brands: ["LJ"],
        statedCount: { count: 7, counts: "Boeing 737-8s", by: "report", of: "LJ" },
        source: {
          label: "Economist Korea (Korean)",
          url: "https://economist.co.kr/article/view/ecn202612020039",
          secondHand: true,
          by: "report",
        },
      },
      {
        fact: "A Jin Air official said the plan to fit Starlink to its aircraft in sequence within 2026 was unchanged, that the service would launch on the aircraft fitted by then, and that Jin Air plans to go through various tests for a stable introduction. Jin Air had not given a service start date.",
        asOf: "2026-11-16",
        superseded: true,
        replacedBy: { asOf: "2026-12-02", opens: "Jin Air said on December 2, 2026" },
        brands: ["LJ"],
        source: {
          label: "EconomyTalk News (Korean)",
          url: "https://www.economytalk.kr/news/articleView.html?idxno=425348",
          secondHand: true,
          by: "report",
        },
      },
      {
        // Our words for the report's: "Jin Air plans to begin installing
        // Starlink on its Boeing 737-8 aircraft, while Air Busan and Air Seoul
        // are reviewing suitable aircraft for the system. The three LCCs will
        // be merged into converged Jin Air following the integration of
        // Korean Air and Asiana Airlines."
        fact: "Jin Air plans to start its Starlink installs with its Boeing 737-8s, and Air Busan and Air Seoul had not yet settled which of their aircraft would take the system, The Korea Times reported. It also reported that the three airlines are to become one Jin Air once Korean Air and Asiana are integrated.",
        asOf: "2026-09-30",
        source: {
          label: "The Korea Times",
          url: "https://www.koreatimes.co.kr/business/companies/20260930/starlink-wi-fi-raises-cost-dilemma-for-lccs",
          by: "report",
        },
      },
      {
        fact: "Korean Air said Starlink in-flight Wi-Fi would be introduced in sequence on all aircraft of the five Hanjin Group airlines: Korean Air, Asiana Airlines, Jin Air, Air Busan and Air Seoul. Jin Air starts with the Boeing 737-8, the type on which it already offered Wi-Fi; Air Busan and Air Seoul were reviewing which type to fit first. The start of service differs by airline and was expected from the third quarter of 2026 at the earliest.",
        asOf: "2025-12-05",
        source: {
          label: "Korean Air newsroom (Korean)",
          url: HANJIN_GROUP_RELEASE,
          by: "airline",
        },
      },
      {
        // "별도의 이용료나 회원가입 없이 모든 탑승객이"
        fact: "Jin Air's Starlink Wi-Fi is free for all passengers, with no membership sign-up, Travel Times reported on December 7, 2026.",
        asOf: "2026-12-07",
        brands: ["LJ"],
        source: {
          label: "Travel Times (Korean)",
          url: "https://www.traveltimes.co.kr/news/articleView.html?idxno=500872",
          by: "report",
        },
      },
      {
        fact: "On a Jin Air flight of December 5, 2026, a Hankyung reporter got online by agreeing to the rules of use, entering a name and seat number and watching two 30-second adverts.",
        asOf: "2026-12-07",
        brands: ["LJ"],
        source: {
          label: "Hankyung (Korean)",
          url: "https://www.hankyung.com/article/202612072695i",
          by: "report",
        },
      },
    ],
  },
  {
    // The release says the rollout "is expected in 2027" and gives no finish
    // date, so the entry gives none either.
    slug: "air-tahiti-nui",
    name: "Air Tahiti Nui",
    shortName: "Air Tahiti Nui",
    iata: "TN",
    status: "announced",
    statusLabel: "Announced for 2027",
    summary:
      "Air Tahiti Nui said on November 3, 2026 that it had signed an agreement with SpaceX to equip its entire Boeing 787-9 fleet with Starlink, free in all travel classes, and that the rollout was expected in 2027. On November 19, 2026 it named the Wi-Fi then on board as Panasonic eXConnect.",
    facts: [
      {
        fact: "Air Tahiti Nui and SpaceX have signed an agreement to equip the airline's entire Boeing 787-9 fleet with Starlink Wi-Fi, which Air Tahiti Nui says will be free in all travel classes. The rollout of Starlink on its aircraft is expected in 2027.",
        asOf: "2026-11-03",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Air Tahiti Nui news",
          url: "https://www.airtahitinui.com/en/news/corporate/starlink-free-ultra-high-speed-wi-fi-coming-soon-air-tahiti-nui",
          by: "airline",
        },
      },
      {
        fact: "Air Tahiti Nui received the Best Wi-Fi in the South Pacific award from APEX for its current Panasonic eXConnect high-speed Wi-Fi service, which it says is currently available on board.",
        asOf: "2026-11-19",
        source: {
          label: "Air Tahiti Nui news",
          url: "https://www.airtahitinui.com/en/news/corporate/air-tahiti-nui-named-apex-five-star-major-airline-ninth-consecutive-year-and-wins",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "ana",
    name: "ANA (All Nippon Airways)",
    shortName: "ANA",
    iata: "NH",
    status: "announced",
    statusLabel: "Announced, installs from 2028",
    summary:
      "ANA said on December 25, 2026 that it would progressively install SpaceX Starlink on its international and domestic Boeing 787s (787-8, 787-9, and 787-10) starting in 2028, free in every cabin class, excluding long-haul international 787-9s already announced for Viasat. In a separate release on December 25, 2026, ANA said the Embraer E190-E2s it was due to receive from 2028 would have SES multi-orbit Wi-Fi, with Viasat on its B767s and announced for its B777-9s.",
    facts: [
      {
        fact: "ANA announced it will progressively introduce SpaceX Starlink on its international and domestic Boeing 787 aircraft (787-8, 787-9, and 787-10) beginning in 2028, free in every cabin class from gate to gate (subject to destination authority regulations, where it may run from about five minutes after takeoff to five minutes before landing). Long-haul international Boeing 787-9 aircraft already announced for Viasat high-speed Wi-Fi are excluded; the release gives no aircraft count.",
        asOf: "2026-12-25",
        // "Beginning in 2028".
        goals: [{ by: "2028-12-31" }],
        source: {
          label: "ANA press release",
          url: "https://www.ana.co.jp/group/en/pr/202612/20261225-1.pdf",
          by: "airline",
        },
      },
      {
        // The jets are on order: ANA is due to receive the first in 2028 and
        // they come with the system (Ikaros on this release, December 25, 2026).
        fact: "In a separate release on December 25, 2026, ANA said it will progressively introduce SES's multi-orbit (LEO and GEO) connectivity system on the Embraer E190-E2 regional jets it is due to receive from 2028, free in every cabin class, while noting Viasat high-speed Wi-Fi is already available on Boeing 767s and announced for upcoming Boeing 777-9 and long-haul international Boeing 787-9 aircraft.",
        asOf: "2026-12-25",
        // "Starting in 2028".
        goals: [{ by: "2028-12-31" }],
        source: {
          label: "ANA press release (SES)",
          url: "https://www.ana.co.jp/group/en/pr/202612/20261225-2.pdf",
          by: "airline",
        },
      },
      {
        // Second failure for this one claim, in a second form. The per-type
        // breakdown (18 B777-9s, 19 B787-9s) exists only in the release's fleet
        // table IMAGE — ANA's prose stops at "Aircraft scheduled to offer
        // Viasat in-flight internet service:" — and the "43 aircraft" total was
        // ours, summed off that image. A number read out of a picture and a
        // number added up from one are both unsourced; this now says only what
        // ANA's own sentences say.
        fact: "ANA said on August 5, 2025 that it had selected Viasat Amara, Viasat's next-generation in-flight connectivity solution, and was launching free, high-speed in-flight internet in all classes on international routes, starting with its B767-300ERs: three by the end of FY 2025 and all six by FY 2026, with the system also going into additional new international aircraft after FY 2026. ANA then aimed to offer the free service on more than 80% of its international fleet by the end of 2030.",
        asOf: "2025-08-05",
        goals: [
          {
            by: "2026-03-31",
            since:
              "ANA's international Wi-Fi page, read December 4, 2026, lists the B767 service as complimentary for all classes and gives no count of aircraft.",
          },
          {
            by: "2027-03-31",
            since:
              "ANA's international Wi-Fi page, read December 4, 2026, lists the B767 service as complimentary for all classes and gives no count of aircraft.",
          },
          { by: "2030-12-31" },
        ],
        source: {
          label: "ANA Group press release",
          url: "https://www.anahd.co.jp/group/en/pr/202508/20250805.html",
        },
      },
      {
        // ANA's own page, undated: what it says of the B767 today. It gives no
        // count of aircraft, so the 2025 counts above stay ANA's last word on them.
        fact: 'Under B767, ANA\'s international Wi-Fi page says "Service is complimentary." and that "ANA Wi-Fi Service Powered by Viasat" is complimentary for all classes. The page gives no count of aircraft.',
        accessed: "2026-12-04",
        source: {
          label: "ANA (international Wi-Fi page)",
          url: "https://www.ana.co.jp/en/jp/guide/inflight/service/international/wifi/",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "easyjet",
    name: "easyJet",
    shortName: "easyJet",
    iata: "U2",
    status: "announced",
    statusLabel: "Announced, installs from 2027",
    summary:
      "easyJet announced on October 26, 2026 that Starlink would come to its A320, A320neo and A321neo fleet from the first half of 2027, with the rollout then expected to be completed by early 2028. Its results of November 25, 2026 said installation was scheduled to start in spring 2027. Not planned for the A319s.",
    facts: [
      {
        fact: "easyJet's results for its 2026 financial year, published on November 25, 2026, say Starlink installation is scheduled to start in spring 2027.",
        asOf: "2026-11-25",
        // Spring, read to its last day.
        goals: [{ by: "2027-06-20" }],
        source: {
          label: "easyJet final results",
          url: "https://mfn.se/a/easyjet/final-results",
          by: "airline",
        },
      },
      {
        fact: "easyJet will offer Wi-Fi onboard for the first time, with Starlink deployed from the first half of 2027 across its A320, A320neo and A321neo fleet. The rollout is expected to be completed by early 2028.",
        asOf: "2026-10-26",
        // "From the first half of 2027"; complete "by early 2028".
        goals: [{ by: "2027-06-30" }, { by: "2028-04-30" }],
        source: {
          label: "easyJet Media Centre",
          url: "https://www.easyjet.com/en/news/airline/story/easyjet-to-offer-connectivity-onboard-for-the-first-time-with-starlink-the-fastest-wi-fi-in-the-sky-with-rapid-roll-out-coming-from-2027",
          mirror:
            "https://web.archive.org/web/20261030095740/https://www.easyjet.com/en/news/airline/story/easyjet-to-offer-connectivity-onboard-for-the-first-time-with-starlink-the-fastest-wi-fi-in-the-sky-with-rapid-roll-out-coming-from-2027",
        },
      },
      {
        fact: "easyJet's A319-100s, which are gradually being replaced, will not get Starlink, according to the airline. The announcement did not say whether the Wi-Fi will be free.",
        asOf: "2026-10-26",
        source: {
          label: "AeroTime",
          url: "https://www.aerotime.aero/articles/easyjet-starlink-wifi-spacex-airbus-elon-musk",
        },
      },
    ],
  },
  {
    slug: "cebu-pacific-indigo",
    // Same brand-led rule as IAG: Frontier and Wizz Air carry the search
    // volume that the group name absorbs but can never rank for.
    name: "Frontier, Wizz Air, Volaris, JetSMART & Cebu Pacific (Indigo Partners)",
    shortName: "Frontier + Cebu Pacific",
    iata: "5J",
    status: "announced",
    statusLabel: "Announced for 2027",
    // The year is said of all five: each has a dated fact of its own below
    // that gives it.
    headline:
      "Do Frontier, Wizz Air, Volaris, JetSMART & Cebu Pacific Have Starlink? Not Yet — Announced for 2027",
    // Five names and the answer don't fit in 60 characters; the count of the
    // rest says there are five.
    title: "Frontier, Wizz Air, Cebu Pacific & 2 More: Starlink? Not Yet",
    // Dated, and in the past tense: a summary has no goal to hang a note on,
    // so "Frontier says its installs start in the first quarter of 2027"
    // would call that quarter the future for good.
    summary:
      "A Starlink deal for the Indigo Partners airlines (Frontier, Wizz Air, Volaris, JetSMART and Cebu Pacific), covering more than 1,000 aircraft, was announced on July 14, 2026, when Cebu Pacific, Volaris and JetSMART said they expected their rollouts to begin in 2027; Frontier said on October 28, 2026 that its installs would start in the first quarter of 2027.",
    aliases: ["cebu-pacific", "frontier", "wizz-air", "volaris", "jetsmart"],
    ownBrand: { name: "Cebu Pacific", alias: "cebu-pacific", starts: "Announced for 2027" },
    brandCodes: {
      F9: { name: "Frontier", alias: "frontier", starts: "Announced for 2027" },
      W6: { name: "Wizz Air", alias: "wizz-air", starts: "Announced for 2027" },
      Y4: { name: "Volaris", alias: "volaris", starts: "Announced for 2027" },
      JA: { name: "JetSMART", alias: "jetsmart", starts: "Announced for 2027" },
    },
    facts: [
      {
        // The release's second sentence, about Cebu Pacific's own introduction
        // of Starlink: "The rollout is expected to begin in 2027." It comes
        // before the paragraph that names the other four airlines.
        fact: "Cebu Pacific will be Southeast Asia's first low-cost carrier with Starlink and expects its rollout to begin in 2027, part of an Indigo Partners portfolio deal (Frontier, Wizz Air, Volaris, JetSMART, Cebu Pacific) covering more than 1,000 aircraft.",
        asOf: "2026-07-14",
        goals: [{ by: "2027-12-31" }],
        brands: ["5J"],
        source: {
          label: "PR Newswire",
          url: "https://www.prnewswire.com/apac/news-releases/cebu-pacific-to-become-southeast-asias-first-low-cost-airline-to-introduce-starlink-the-fastest-wi-fi-in-the-sky-302824918.html",
        },
      },
      {
        // The "first of the Indigo carriers" framing is not what the release
        // claims — Frontier says "first US airline", with its own qualifier.
        fact: "Frontier plans to launch its first Starlink-equipped aircraft in early 2027 and says it will be the first US airline to offer passengers Starlink access through a new system managed directly by Starlink.",
        asOf: "2026-07-14",
        // "In early 2027".
        goals: [{ by: "2027-04-30" }],
        brands: ["F9"],
        source: {
          label: "Frontier Airlines newsroom",
          url: "https://news.flyfrontier.com/frontier-airlines-to-offer-starlink-the-fastest-wifi-in-the-sky/",
        },
      },
      {
        // Two speakers. The CEO's prepared remarks: "Starlink Wi Fi installation
        // beginning in the first quarter." The "aircraft by aircraft" line ends
        // an answer the chief commercial officer gives (the analyst replies
        // "Thanks, Bobby"), though the transcript prints a Dempsey label inside
        // it: "Starlink is gonna start installing in the first quarter, and we
        // will roll that out aircraft by aircraft throughout 2027."
        fact: "On Frontier's October 28, 2026 earnings call, its chief executive said Starlink Wi-Fi installation begins in the first quarter of 2027, and its chief commercial officer said Frontier will roll Starlink out aircraft by aircraft throughout 2027.",
        asOf: "2026-10-28",
        // The call's "first quarter" is 2027's: it was held in October 2026,
        // and the second speaker's sentence runs on into "throughout 2027".
        goals: [{ by: "2027-03-31" }, { by: "2027-12-31" }],
        brands: ["F9"],
        source: {
          label: "Motley Fool (Frontier Q3 2026 earnings call transcript)",
          url: "https://www.fool.com/earnings/call-transcripts/2026/10/28/frontier-ulcc-q3-2026-earnings-call-transcript/",
          secondHand: true,
          by: "report",
        },
      },
      {
        // Holger Blankenstein's prepared remarks: "We will extend this
        // engagement strategy through Starlink high-speed Wi-Fi, expected next
        // year." The call was in October 2026.
        fact: "On Volaris's October 27, 2026 earnings call, its executive vice president said the airline expected Starlink high-speed Wi-Fi in 2027.",
        asOf: "2026-10-27",
        goals: [{ by: "2027-12-31" }],
        brands: ["Y4"],
        source: {
          label: "Stock Analysis (Volaris Q3 2026 earnings call transcript)",
          url: "https://stockanalysis.com/quote/bmv/VOLAR.A/transcripts/712646-q3-2026/",
          secondHand: true,
          by: "report",
        },
      },
      {
        // In Spanish: "La instalación comenzará a partir de 2027 y abarcará
        // más de 150 aeronaves".
        fact: "Volaris announced Starlink for its whole fleet of Airbus A320 and A321 aircraft on July 14, 2026: more than 150 aircraft, with installation to begin from 2027, EnElAire reported.",
        asOf: "2026-07-19",
        goals: [{ by: "2027-12-31" }],
        brands: ["Y4"],
        source: {
          label: "EnElAire (in Spanish)",
          url: "https://enelaire.mx/2026/07/19/volaris-incorporara-internet-de-starlink-en-toda-su-flota-a-partir-de-2027/",
          by: "report",
        },
      },
      {
        // In Spanish: "La implementación comenzará en 2027 y alcanzará toda la
        // flota Airbus A320 y A321 de la compañía".
        fact: "JetSMART announced Starlink for its whole fleet of Airbus A320 and A321 aircraft, with the rollout to begin in 2027, ArTrip Journal reported on July 14, 2026.",
        asOf: "2026-07-14",
        goals: [{ by: "2027-12-31" }],
        brands: ["JA"],
        source: {
          label: "ArTrip Journal (in Spanish)",
          url: "https://www.artripjournal.com/jetsmart-llevara-internet-de-alta-velocidad-a-bordo-con-starlink-desde-2027/",
          by: "report",
        },
      },
      {
        fact: "Wizz Air said Starlink installs across its fleet begin in 2027, and that every new-generation Wizz Air aircraft is expected to have it.",
        asOf: "2026-06-08",
        // Installs "begin in 2027".
        goals: [{ by: "2027-12-31" }],
        brands: ["W6"],
        source: {
          label: "Wizz Air newsroom",
          url: "https://www.wizzair.com/en-gb/information-and-services/about-us/news/2026/06/08/wizz-air-declares-the-beginning-of-the-end-for-airplane-mode",
        },
      },
      {
        // dpa, from a press briefing. In German: "2027 sollen rund 100
        // Flugzeuge ausgerüstet werden, den Anfang machten die neueren
        // Maschinen", "Der Einbau solle Anfang 2027 beginnen", "Für die
        // Passagiere wird das Bordinternet kostenpflichtig sein".
        fact: "Wizz Air's head of communications said about 100 aircraft are to get Starlink in 2027, the newer ones first, with installs starting early that year. Passengers will pay for access; he said the price will be very low.",
        asOf: "2026-12-03",
        // About 100 aircraft "in 2027"; installs "starting early" that year,
        // read to the end of April, as the file reads "early".
        goals: [{ by: "2027-12-31" }, { by: "2027-04-30" }],
        brands: ["W6"],
        source: {
          label: "airliners.de",
          url: "https://www.airliners.de/starlink-deal-kostet-wizz-air-nichts/91879",
          by: "report",
        },
      },
      {
        // Airliner World, from the CAPA Airline Leader Summit in Milan.
        fact: "Wizz Air's chief commercial officer Ian Malin said passengers will pay dynamically priced charges for inflight internet, with Starlink setting prices within limits imposed by the airline and pricing influenced by uptake; he said: \"It's going to be very affordable.\" The Wizz Air app will be accessible free of charge. Wizz Air is targeting February 2027 for its first installation, subject to maintenance slot and equipment availability, and he expects the rollout across the carrier's fleet of 273 aircraft to take at least a year, with installations done during maintenance.",
        asOf: "2026-12-10",
        // The first installation, "targeting February 2027".
        goals: [{ by: "2027-02-28" }],
        brands: ["W6"],
        source: {
          label: "Airliner World",
          url: "https://airlinerworld.com/wizz-air-starlink-dynamic-pricing/",
          by: "report",
        },
      },
    ],
  },
  {
    slug: "air-canada",
    name: "Air Canada",
    shortName: "Air Canada",
    iata: "AC",
    // Was `announced`, which derives "Not Yet — It's Committed" and the body
    // line "no Air Canada aircraft flies with Starlink today". Both were false:
    // the Jetz charter A320s were fitted in summer 2025. The old entry also
    // read the Q400 count off the wrong programme — 25 is the seat retrofit,
    // the Wi-Fi fit is nine aircraft — and every specific it published was
    // sourced to a Runway Girl article no automated client can open. That
    // citation is gone; what follows is what readable sources actually say.
    status: "installing",
    statusLabel: "On four charter A320s; some Jazz Dash 8-400s reported",
    headline:
      "Does Air Canada Have Starlink? On Four Charter A320s and, as Reported, Some Jazz Dash 8-400s",
    title: "Does Air Canada Have Starlink? Some Dash 8s, Reports Say",
    summary:
      "Three outlets report Starlink on some Dash 8 turboprops that Jazz flies for Air Canada, which itself doesn't name it. None says how many. Engadget puts them on short flights from Toronto's Billy Bishop airport to Montreal and Ottawa; Air Canada lists free Wi-Fi, sponsored by Bell, on flights at that airport. Starlink is also on its four Jetz charter A320s, installed over summer 2025. We have found no report of it on the mainline fleet.",
    facts: [
      {
        // Air Canada's own page, which carries no date, so the date is the
        // read. It answers the gap the summary used to name: the September
        // 2025 release said the service would begin, and this lists it as on
        // offer. Its listing names neither Starlink nor a count; the Starlink
        // attribution stays with De Havilland's release below. The page's
        // line on long-haul Wi-Fi in 2027 names no provider and is left out.
        fact: 'Air Canada\'s in-flight entertainment and connectivity page lists "Fast, free Wi-Fi on flights at Billy Bishop Toronto City Airport. Sponsored by Bell." and says Air Canada customers can enjoy complimentary streaming-quality internet from gate to gate on its flights there. Its footnote says free Wi-Fi is available on flights equipped with high-speed in-flight connectivity. The listing names neither Starlink nor a number of aircraft.',
        accessed: "2026-12-01",
        source: {
          label: "Air Canada (in-flight entertainment and connectivity)",
          url: "https://www.aircanada.com/ca/en/aco/home/fly/onboard/in-flight-entertainment-and-connectivity.html",
          by: "airline",
        },
      },
      {
        fact: "Air Canada's Jetz fleet, four A320s configured for charter operations, had Starlink inflight internet installed over the summer of 2025, with limited commercial availability.",
        asOf: "2025-09-11",
        source: {
          label: "PaxEx.Aero",
          url: "https://paxex.aero/air-canada-jetz-starlink-service/",
        },
      },
      {
        // The 25 is the CABIN programme; Wi-Fi is "on select aircraft
        // initially". Reading 25 as the Starlink count is the error the old
        // entry made, and Air Canada's own release settles it in one sentence.
        fact: "Air Canada announced that 25 De Havilland Dash 8-400s operated for Air Canada Express by Jazz Aviation will undergo a full cabin redesign with new seating and interiors and, on select aircraft initially flying from Billy Bishop Toronto City Airport, onboard Fast, Free Wi-Fi sponsored by Bell, an industry first for the type, beginning in October 2025. Installation of Wi-Fi on the balance of the Dash 8-400 fleet is still being determined. Air Canada's own release does not name Starlink.",
        asOf: "2025-09-17",
        goals: [
          {
            by: "2025-10-31",
            since:
              "Air Canada's connectivity page, read December 1, 2026, lists fast, free Wi-Fi on flights at Billy Bishop Toronto City Airport.",
          },
        ],
        source: {
          label: "Air Canada media release",
          url: "https://www.aircanada.com/media/air-canada-elevates-the-regional-flying-experience-with-reimagined-q-400-amenities-offering-new-standards-of-comfort/",
        },
      },
      {
        fact: "De Havilland Canada announced Starlink in-flight internet on the Dash 8-400 the same day, as a factory option or a retrofit for in-service aircraft, the first De Havilland Canada aircraft in the world to deliver the service, with gate-to-gate internet access even in remote regions.",
        asOf: "2025-09-17",
        source: {
          label: "De Havilland Canada",
          url: "https://dehavilland.com/partnerships/de-havilland-canada-brings-starlink-in-flight-internet-on-dash-8-fleet/",
        },
      },
      {
        fact: "Air Canada planned to fit nine of the Dash 8-400s initially, enough to cover Billy Bishop flights to Ottawa and Montreal plus spares, with the first aircraft expected to enter passenger service in October 2025.",
        asOf: "2025-09-17",
        goals: [
          {
            by: "2025-10-31",
            since:
              "Air Canada's connectivity page, read December 1, 2026, lists fast, free Wi-Fi on flights at Billy Bishop Toronto City Airport.",
          },
        ],
        source: {
          label: "PaxEx.Aero",
          url: "https://paxex.aero/air-canada-q400-starlink/",
        },
      },
      // Three outlets' own lists of who flies Starlink. None says how it knows
      // or how many aircraft, and Air Canada names no supplier, so the words
      // stay "reported" in every line above.
      {
        fact: "Air Canada has added Starlink to some of its Air Canada Jazz Dash 8-400s, on short flights from Toronto's Billy Bishop airport to Montreal and Ottawa, Engadget reported. It said it was unclear whether a broader rollout is planned, and gave no number of aircraft.",
        asOf: "2026-11-01",
        source: {
          label: "Engadget",
          url: "https://www.engadget.com/2300275/starlink-wifi-how-to-check-upcoming-flight/",
          by: "report",
        },
      },
      {
        fact: "Jazz Aviation, which operates regional flights on behalf of Air Canada, has equipped select Dash 8 turboprops with Starlink, Business Insider reported. It gave no number of aircraft.",
        asOf: "2026-10-05",
        source: {
          label: "Business Insider (on AOL)",
          url: "https://www.aol.com/articles/elon-musks-starlink-dominating-flight-193830000.html",
          by: "report",
        },
      },
      {
        fact: "Aerospace Global News listed Air Canada as live with Starlink on selected Jazz Dash 8-400s, and said Starlink is not the system used on Air Canada's mainline fleet. It gave no number of aircraft.",
        asOf: "2026-09-17",
        source: {
          label: "Aerospace Global News",
          url: "https://aerospaceglobalnews.com/news/airlines-starlink-wifi-full-list-2026/",
          by: "report",
        },
      },
    ],
  },

  {
    // Was `trial` until its November 30, 2026 release committed the jet
    // fleet. The 2025 trial fact stays as the dated record; the release
    // speaks of the trials in the past tense and names no aircraft flying
    // Starlink today, so the stage is a plan, not an install.
    slug: "air-new-zealand",
    name: "Air New Zealand",
    shortName: "Air NZ",
    titleName: "Air New Zealand",
    iata: "NZ",
    status: "announced",
    statusLabel: "Announced, domestic jets from early 2027",
    trialAside: "beyond the trial it began in June 2025",
    summary:
      "Air New Zealand said on November 30, 2026 that free Starlink Wi-Fi would come to its domestic jets from early 2027, and that installs on international jets were expected to begin from mid-2027; its ATR and Q300 turboprops are not included. Its Starlink page, read December 20, 2026, said all domestic and international jets would be completed by the end of 2028. It had trialled Starlink since June 2025.",
    facts: [
      {
        fact: "Air New Zealand is bringing free Starlink Wi-Fi to its domestic jets from early 2027, operating across the airline's main trunk routes. Installation on international jet aircraft is expected to begin from mid-2027. The rollout does not include the airline's ATR or Q300 turboprop aircraft, and access to Starlink will be free to customers on equipped aircraft.",
        asOf: "2026-11-30",
        // Domestic jets "from early 2027"; international installs "from mid-2027".
        goals: [{ by: "2027-04-30" }, { by: "2027-08-31" }],
        source: {
          label: "Air New Zealand newsroom",
          url: "https://www.airnewzealandnewsroom.com/press-release-2026-air-new-zealand-takes-customer-experience-to-new-heights-with-starlink-wi-fi-new-cabins-and-more-choice",
          by: "airline",
        },
      },
      {
        // The release cited above gives only start dates; the airline's own
        // Starlink page adds the finish.
        fact: "Air New Zealand says its Starlink Wi-Fi will roll out progressively across its domestic and international jet fleets from early 2027, with all domestic and international jets completed by the end of 2028.",
        accessed: "2026-12-20",
        // Domestic rollout "from early 2027"; all jets by "the end of 2028".
        goals: [{ by: "2027-04-30" }, { by: "2028-12-31" }],
        source: {
          label: "Air New Zealand Starlink Wi-Fi page",
          url: "https://www.airnewzealand.com/starlink-wi-fi",
          by: "airline",
        },
      },
      {
        // The release says only "an ATR" — never "ATR 72-600" — and its
        // first-ever claim is about trialling Wi-Fi on a turboprop, not about
        // installing Starlink on one. ZK OXE is the A320, not the turboprop.
        fact: "Air New Zealand began a domestic Starlink trial on June 10, 2025 with Airbus A320 ZK OXE, an ATR turboprop to follow later that month. In the airline's words, it is the first airline in the world to trial Wi-Fi on a turboprop. Wi-Fi was free during the trial, and the airline said customer feedback would guide its decision-making as it considered connectivity options for its domestic fleet.",
        asOf: "2025-06-10",
        source: {
          label: "Air New Zealand newsroom",
          url: "https://www.airnewzealandnewsroom.com/onboard-starlink-wi-fi-trial-taking-connectivity-to-the-skies",
        },
      },
    ],
  },

  // ── Not Starlink — the negative pages ──────────────────────────────────────
  {
    slug: "delta",
    aliases: ["delta-air-lines", "delta-airlines"],
    name: "Delta Air Lines",
    shortName: "Delta",
    iata: "DL",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Amazon Leo",
    headline: "Does Delta Have Starlink? No — It Chose Amazon Leo",
    insteadOf:
      "Amazon Leo (LEO satellites), with installs announced to begin in 2028; free Viasat/Hughes-powered Delta Sync Wi-Fi for SkyMiles members meanwhile",
    summary:
      "Delta chose Amazon Leo, and said on March 31, 2026 that installs on an initial 500 aircraft would begin in 2028; Amazon said the same day that Leo Wi-Fi would be free for SkyMiles members. Until Leo arrives, Delta Sync Wi-Fi runs on Viasat and Hughes.",
    facts: [
      {
        fact: "Delta signed with Amazon Leo (Amazon's low-Earth-orbit constellation, formerly Project Kuiper) rather than Starlink, with an initial installation on 500 aircraft beginning in 2028.",
        asOf: "2026-03-31",
        // Installs "beginning in 2028".
        goals: [{ by: "2028-12-31" }],
        source: {
          label: "Delta News Hub",
          url: "https://news.delta.com/delta-amazon-leo-sign-agreement-deliver-next-era-connected-travel-and-digital-experiences",
        },
      },
      {
        fact: "Leo-powered in-flight Wi-Fi will remain free for all Delta SkyMiles members.",
        asOf: "2026-03-31",
        source: {
          label: "Amazon Leo announcement",
          url: "https://www.aboutamazon.com/news/amazon-leo/amazon-leo-delta-in-flight-wifi-2028",
        },
      },
      {
        fact: "Until Leo arrives, Delta's existing free Wi-Fi (Delta Sync, free for SkyMiles members) continues on Viasat and Hughes satellite service across most of the mainline fleet.",
        asOf: "2026-03-31",
        source: {
          label: "CNBC",
          url: "https://www.cnbc.com/2026/03/31/delta-air-lines-amazon-leo-inflight-wi-fi.html",
        },
      },
      {
        // The media kit hedges the 2028 start; the March deal facts above
        // don't, so this one carries the hedge in Delta's own words.
        fact: "Delta plans to begin bringing Amazon Leo connectivity to aircraft starting in 2028, subject to technical, certification and deployment milestones. More than 1,300 Delta aircraft, over 95% of the fleet, already have free Wi-Fi for SkyMiles members.",
        asOf: "2026-10-21",
        // "Starting in 2028".
        goals: [{ by: "2028-12-31" }],
        source: {
          label: "Delta media kit",
          url: "https://news.delta.com/mediakit/delta-sync-wi-fi-and-seatback-deltas-connected-onboard-experience",
          by: "airline",
        },
      },
      {
        // A note to SkyMiles members on Wi-Fi in general. It names Viasat's
        // satellites as boosting speeds meanwhile, and neither Amazon Leo nor
        // Starlink. Its "Early next year" is typed with the year: a flight
        // answer repeats this fact for months, and from January 1 "next
        // year" would have read as 2028.
        fact: "Delta's chief executive wrote to SkyMiles members that more than 95% of Delta's aircraft are now equipped with fast, free global Wi-Fi, that coverage reached its trans-Pacific routes the month before, and that in early 2027 Delta will offer free Wi-Fi on its entire fleet.",
        asOf: "2026-11-21",
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Delta News Hub",
          url: "https://news.delta.com/update-ed-bastian-skymiles-members-whats-new-and-whats-next-delta",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "jetblue",
    name: "JetBlue Airways",
    shortName: "JetBlue",
    iata: "B6",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Amazon Leo",
    headline: "Does JetBlue Have Starlink? No — It Chose Amazon Leo",
    insteadOf:
      "Its free Fly-Fi Wi-Fi, with Amazon Leo (LEO satellites) announced for select aircraft from 2027",
    summary:
      "JetBlue said on September 4, 2025 that it had chosen Amazon Leo (then called Project Kuiper) to improve its free Fly-Fi Wi-Fi on select aircraft beginning in 2027.",
    facts: [
      {
        fact: "JetBlue was announced as the first airline to use Amazon's low-Earth-orbit satellites (then called Project Kuiper), on select aircraft beginning in 2027, with its onboard Wi-Fi to stay free for all customers.",
        asOf: "2025-09-04",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Amazon announcement",
          url: "https://www.aboutamazon.com/news/innovation-at-amazon/jetblue-amazon-project-kuiper-in-flight-wifi-partnership",
        },
      },
    ],
  },
  {
    slug: "allegiant",
    aliases: ["allegiant-air", "sun-country", "sun-country-airlines"],
    name: "Allegiant Air",
    shortName: "Allegiant",
    iata: "G4",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Amazon Leo",
    headline: "Does Allegiant Have Starlink? No — It Chose Amazon Leo",
    insteadOf:
      "No onboard Wi-Fi yet; Amazon Leo (LEO satellites) announced as its first, beginning in early 2028",
    summary:
      "Allegiant said on December 2, 2026 that it had chosen Amazon Leo for its first onboard Wi-Fi, free for Allways Rewards members, beginning in early 2028 and reaching Sun Country, which it owns, over time.",
    facts: [
      {
        // The release's "combined fleet of nearly 200 aircraft" counts Sun
        // Country's freighters too, and it does not say that all of them get
        // it, so the figure is left out. "Neither Allegiant nor Sun Country
        // has offered onboard Wi-Fi before" is its chief executive's quote.
        fact: "Allegiant will introduce Amazon Leo Wi-Fi, free for Allways Rewards members, beginning in early 2028, with deployment expected across the combined Allegiant and Sun Country fleet. Its chief executive said that neither airline had offered onboard Wi-Fi before.",
        asOf: "2026-12-02",
        goals: [{ by: "2028-04-30" }],
        source: {
          label: "Allegiant newsroom",
          url: "https://newsroom.allegiantair.com/press-releases/press-release-details/2026/Fast-Free-Wi-Fi-Powered-by-Amazon-Leo-Is-Taking-Off-on-Allegiant-Flights-Beginning-in-2028/default.aspx",
          by: "airline",
        },
      },
      {
        fact: "Sun Country says the Amazon Leo Wi-Fi rollout is expected to begin in early 2028 and take place over time across the combined fleet, complimentary for Rewards members.",
        asOf: "2026-12-02",
        goals: [{ by: "2028-04-30" }],
        source: {
          label: "Sun Country",
          url: "https://stories.suncountry.com/post/coming-aboard-fast-free-wi-fi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "latam",
    aliases: ["latam-airlines"],
    name: "LATAM Airlines",
    shortName: "LATAM",
    iata: "LA",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose SES multi-orbit",
    insteadOf: "SES multi-orbit (GEO + Eutelsat OneWeb LEO) on 60+ new Airbus and Embraer aircraft",
    summary:
      "LATAM chose SES multi-orbit (GEO plus Eutelsat OneWeb LEO), investing over US$25 million to equip more than 60 new Airbus and Embraer aircraft.",
    facts: [
      {
        // The SES release carries the aircraft scope and nothing else: no
        // dollar figure, no orbit architecture, no mention of Starlink. Those
        // three live on the facts below, each with the source that says them.
        fact: "LATAM selected SES multi-orbit inflight connectivity: more than 60 Airbus (A320neo and A321XLR) and Embraer (E195-E2) aircraft were then to be equipped with SES services in the coming years.",
        asOf: "2026-07-29",
        source: {
          label: "SES press release",
          url: "https://www.ses.com/news/press-release/ses-launches-multiorbit-satellite-connectivity-on-latam-airbus-embraer-fleet",
        },
      },
      {
        fact: "The LATAM system is the Gilat Sidewinder electronically steered antenna, giving access to SES's global constellation of GEO satellites plus leased capacity on the Eutelsat OneWeb LEO constellation.",
        asOf: "2026-07-29",
        source: {
          label: "PaxEx.Aero",
          url: "https://paxex.aero/latam-inflight-internet-ses-multiorbit/",
        },
      },
      {
        fact: "LATAM said on August 25, 2026 that it will invest more than US$25 million in the programme and offer the service free of charge to LATAM Pass members.",
        asOf: "2026-08-25",
        source: {
          label: "Air Data News",
          url: "https://www.airdatanews.com/latam-invests-us-25-million-in-multi-orbit-wi-fi-for-new-aircraft/",
        },
      },
    ],
  },
  {
    slug: "etihad",
    aliases: ["etihad-airways"],
    name: "Etihad Airways",
    shortName: "Etihad",
    iata: "EY",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Viasat Amara",
    insteadOf: "Viasat Amara across the majority of the fleet",
    summary:
      "Etihad expanded its Viasat partnership in November 2025, deploying Viasat Amara across the majority of its widebody and narrowbody fleet.",
    facts: [
      {
        // The release gives no 2026 timeline of any kind (the old wording's
        // "equipped through 2026" was not in it), and etihad.com is unreachable
        // to every automated client — so this cites Viasat's copy of the same
        // release, which is readable and carries the identical text.
        fact: "Etihad announced an expanded Viasat partnership deploying the next-generation Viasat Amara solution across the majority of its fleet, widebody and narrowbody. Its A321LRs, in service since August 2025, and its A350 deliveries from April 2025 are factory-installed with Viasat's system, joining 787s in service since 2023.",
        asOf: "2025-11-18",
        source: {
          label: "Viasat newsroom (Etihad release)",
          url: "https://www.viasat.com/news/latest-news/aviation/2025/etihad-airways-selects-viasat-amara-for-full-fleet/",
        },
      },
    ],
  },
  {
    slug: "klm",
    name: "KLM Royal Dutch Airlines",
    shortName: "KLM",
    iata: "KL",
    status: "announced",
    statusLabel: "Announced, long-haul from mid-2027",
    // KLM Cityhopper sells its flights under KLM's code; Viasat's release
    // below names it with KLM's European fleet.
    aliases: ["klm-cityhopper", "klm-royal-dutch-airlines"],
    // KLM's Starlink release speaks of intercontinental flights alone, and
    // nothing held announces Starlink for Cityhopper's regional aircraft.
    sharedCodeBrands: [
      {
        name: "KLM Cityhopper",
        alias: "klm-cityhopper",
        statusLabel: "No Starlink announced",
        line: "Viasat names KLM Cityhopper in its in-flight connectivity rollout across KLM's narrowbody and regional fleets, free for Flying Blue members. We hold no Starlink announcement for KLM Cityhopper.",
        fact: "https://www.viasat.com/news/latest-news/aviation/2026/klm-to-accelerate-free-in-flight-wi-fi-offering-across-europe--p/",
      },
    ],
    summary:
      "KLM said on October 8, 2026 that it had chosen Starlink for free Wi-Fi on intercontinental flights for Flying Blue members, to start in mid-2027 and be rolled out in phases. Its European fleet keeps Viasat, free for Flying Blue members on 68 narrowbody and regional aircraft.",
    facts: [
      {
        fact: "KLM has chosen Starlink for free high-speed Wi-Fi on its intercontinental flights, starting in mid-2027. The service will be rolled out in phases, available in all cabin classes, and free for Flying Blue members; other passengers can sign up before or during the flight.",
        asOf: "2026-10-08",
        // "Mid-2027", read to the end of August.
        goals: [{ by: "2027-08-31" }],
        source: {
          label: "KLM newsroom",
          url: "https://news.klm.com/free-high-speed-wi-fi-on-klm-intercontinental-flights/",
          by: "airline",
        },
      },
      {
        fact: "Viasat announced it will deliver fast, full, and free in-flight connectivity for KLM Royal Dutch Airlines, including KLM Cityhopper, across the airline's narrowbody and regional fleets for members of its Flying Blue loyalty program, with a rollout across 68 aircraft in total.",
        asOf: "2026-01-21",
        source: {
          label: "Viasat newsroom (KLM release)",
          url: "https://www.viasat.com/news/latest-news/aviation/2026/klm-to-accelerate-free-in-flight-wi-fi-offering-across-europe--p/",
        },
      },
      {
        fact: "KLM was to enable the complimentary Viasat Ka-band service on half the European fleet as of January 22, 2026, with the remaining planes then due to roll out in the months ahead. KLM's decision to extend its Viasat partnership came 15 months after Air France chose Starlink.",
        asOf: "2026-01-21",
        goals: [
          {
            by: "2026-12-31",
            since: "We hold no later statement from KLM that its European fleet is complete.",
          },
        ],
        source: {
          label: "PaxEx.Aero",
          url: "https://paxex.aero/klm-free-wifi-europe/",
        },
      },
    ],
  },
  {
    slug: "turkish",
    aliases: ["turkish-airlines"],
    name: "Turkish Airlines",
    shortName: "Turkish",
    titleName: "Turkish Airlines",
    iata: "TK",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink commitment",
    insteadOf: "Anuvu Dedicated Space upgrades across 100+ narrowbodies",
    summary:
      "Anuvu said in March 2026 that it was upgrading Wi-Fi on more than 100 Turkish narrowbodies with its Dedicated Space service, 65 of them done. In August 2026 Turkish said it was running a tender with low-orbit providers, naming Amazon and Starlink as examples, for use outside Turkish airspace. Turkey's transport minister said in May 2026 that a Türksat service was planned for the Turkish Airlines fleet in 2027.",
    facts: [
      {
        // Reported in Turkish only; the article doesn't say where Şeker made the
        // announcement, and tags itself "#reklam" for naming brands. It names
        // Amazon and Starlink as examples, not as a shortlist.
        fact: "In August 2026 Turkish Airlines chairman Murat Şeker said the airline is running a tender with low-orbit satellite providers such as Amazon and Starlink. Turkish rules restrict that service inside the country, so the plan is for it to switch on once aircraft leave Turkish airspace, on international flights; the airline is in talks with the deputy transport minister's office and the telecoms regulator BTK.",
        asOf: "2026-08-11",
        source: {
          label: "HavaSosyalMedya (in Turkish)",
          url: "https://havasosyalmedya.com/turk-hava-yollarindan-ucak-ici-internet-icin-ara-cozum-leo-uydulari-ve-mevzuat-temaslari-surecte/",
        },
      },
      {
        // Past tense: a future-dated April 2026 target published in August 2026
        // reads as pending. The source has had no follow-up, so the fact says
        // what was said and when, not what is true now.
        // Anuvu's own release, which a trade site's copy stood in for before.
        fact: "In March 2026 Anuvu said it had begun a performance upgrade of inflight connectivity on more than 100 Turkish Airlines narrowbody aircraft, under an agreement with Turkish Airlines and local partner Profen to deploy Anuvu's Dedicated Space technology. Anuvu's CEO said the service had been deployed across 65 aircraft at that point, with full implementation across all designated aircraft scheduled for completion by April 2026.",
        asOf: "2026-03-25",
        goals: [{ by: "2026-04-30" }],
        source: {
          label: "Anuvu",
          url: "https://www.anuvu.com/our-company/press-releases/detail/333/turkish-airlines-elevates-inflight-connectivity-performance-with-anuvus-dedicated-space",
        },
      },
      {
        // The minister's words, of Türksat's service: not the airline's plan
        // and not Starlink, which the article never mentions.
        fact: "Turkey's Transport and Infrastructure Minister Abdulkadir Uraloğlu said in May 2026 that Türksat's high-speed in-flight internet was due to begin on AJet aircraft in 2026 and was planned to be made available to the Turkish Airlines fleet in 2027, Daily Sabah reported from Anadolu Agency. The report does not mention Starlink.",
        asOf: "2026-05-24",
        goals: [{ by: "2026-12-31" }, { by: "2027-12-31" }],
        source: {
          label: "Daily Sabah, reporting Anadolu Agency",
          url: "https://www.dailysabah.com/business/tech/turksat-set-to-provide-high-speed-in-flight-internet-to-ajet-thy",
          by: "report",
        },
      },
      {
        // Past tense, held to this guide's own date: the August tender above is
        // a later announcement, so "has made none since" would read false now.
        fact: "Turkish Airlines announced plans for free Wi-Fi in July 2024, signing an MoU with TCI Aircraft Interiors and Turksat, and had made no further announcement by the time of this guide, when free unlimited Wi-Fi was still limited to its highest Miles & Smiles elite tiers. Turksat's coverage is not global, and Starlink is named only as one provider Turkish could have chosen to fill the gaps.",
        asOf: "2026-04-29",
        source: {
          label: "AwardWallet — Turkish Airlines Wi-Fi guide",
          url: "https://awardwallet.com/airlines/turkish-airlines-wifi/",
        },
      },
    ],
  },
  {
    slug: "philippine-airlines",
    name: "Philippine Airlines",
    shortName: "Philippine Airlines",
    iata: "PR",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink program",
    insteadOf: "Viasat GX satellite Wi-Fi",
    summary:
      "Philippine Airlines flies Viasat's GX satellite Wi-Fi: a GX customer since 2017, with its A350-1000s taking the system through the HBCplus programme.",
    facts: [
      {
        // The myPAL Wi-Fi plan table (three paid tiers, two MB allowances, a
        // Mabuhay Miles chat tier) used to live here, cited to PAL's own page.
        // That page is an Angular shell: it returns ~10 characters of text and
        // renders its content in the browser, so no client — and no reader
        // without JavaScript — can check a price against it, and prices are
        // exactly the kind of claim that goes stale silently. The tiers are
        // dropped rather than moved to a source that merely looks readable;
        // what stays is the question this page exists to answer, which is who
        // supplies PAL's connectivity.
        fact: "Philippine Airlines' inflight connectivity runs on Viasat's GX network, acquired through the Inmarsat buyout: PAL has been a GX customer since 2017 and an early adopter of line-fit installations from 2018, and Airbus confirmed that PAL's incoming A350-1000s will take GX capacity through its HBCplus programme.",
        asOf: "2024-06-04",
        source: {
          label: "PaxEx.Aero",
          url: "https://paxex.aero/airbus-hbcplus-backlog-philippine-airlines",
        },
      },
      {
        fact: "A July 2026 review of Philippine Airlines' A350-1000 economy cabin reported Viasat Wi-Fi installed on the type and complimentary on the flight.",
        asOf: "2026-07-31",
        source: {
          label: "Simple Flying (PAL A350-1000 economy review)",
          url: "https://simpleflying.com/flight-review-philippine-airlines-airbus-a350-1000-economy-2026",
        },
      },
    ],
  },
  {
    slug: "cathay-pacific",
    name: "Cathay Pacific",
    shortName: "Cathay Pacific",
    iata: "CX",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    insteadOf:
      "Wi-Fi across its entire passenger fleet since August 2025; its A350s use a different supplier from its 777s, A330s and A321neos, and Cathay names neither",
    summary:
      "Cathay Pacific said on December 10, 2026 that next-generation high-speed Wi-Fi with global coverage, the polar region included, would come from late 2027, starting with its A350s and new deliveries; it named no supplier. It says it reached 100 per cent connectivity across its entire passenger fleet in August 2025, its A350s on a different supplier from its 777s, A330s and A321neos. Wi-Fi is complimentary in First and Business, for Diamond and Gold members, and for members in Premium Economy.",
    facts: [
      {
        // The story names no supplier for either system, and no Starlink.
        fact: "Cathay Pacific says it achieved its goal of 100 per cent connectivity across its entire passenger fleet in August 2025. Its Airbus A350s use a different connectivity supplier from its Boeing 777s, Airbus A330s and A321neos, so coverage varies across the world; with no geostationary satellites over the polar regions, flights from North America's east coast lose service for one to three hours.",
        asOf: "2026-07-28",
        source: {
          label: "Cathay Pacific (Cathay Stories)",
          url: "https://www.cathaypacific.com/cx/en_HK/inspiration/cathay-stories/how-inflight-wifi-works.html",
          by: "airline",
        },
      },
      {
        fact: "Complimentary Wi-Fi is available to Cathay Diamond and Gold members, passengers in First and Business class, and Cathay members travelling in Premium Economy; all other passengers can buy internet packages.",
        asOf: "2026-07-28",
        source: {
          label: "Cathay Pacific (Cathay Stories)",
          url: "https://www.cathaypacific.com/cx/en_HK/inspiration/cathay-stories/how-inflight-wifi-works.html",
          by: "airline",
        },
      },
      {
        // A line in the Aria Studio cabin release. It names no supplier, so
        // nothing here says Starlink.
        fact: "Cathay Pacific said on December 10, 2026 that next-generation high-speed Wi-Fi with global coverage, including the Chinese Mainland and the polar region, will be available from late 2027, starting with its Airbus A350 fleet and new aircraft deliveries. The release names no supplier.",
        asOf: "2026-12-10",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Cathay Pacific newsroom",
          url: "https://news.cathaypacific.com/cathay-unveils-aria-studio-redefining-the-customer-experience-as-part-of-its-continued-investment-in-the-future-mahc6z",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "qantas",
    aliases: ["qantas-airways"],
    name: "Qantas",
    shortName: "Qantas",
    iata: "QF",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    insteadOf:
      "Wi-Fi free in all cabins on its connected aircraft; Jetstar names Viasat as the provider used on Qantas flights",
    summary:
      "At its August 2026 results Qantas had Wi-Fi on all its 787-9s and 22 A330s, with an A380 program underway. Jetstar's April 2026 release names Viasat as the provider on Qantas flights, and Qantas Wi-Fi is free in all cabins on connected aircraft.",
    facts: [
      {
        fact: "In its FY26 results presentation of August 27, 2026, the Qantas Group reported Wi-Fi activated across all of Qantas International's 787-9 fleet and 22 A330 aircraft, with an A380 program underway, and an A320 family Wi-Fi program underway at Qantas Domestic.",
        asOf: "2026-08-27",
        source: {
          label: "Qantas Group FY26 investor presentation",
          url: "https://investor.qantas.com/FormBuilder/_Resource/_module/doLLG5ufYkCyEPjF1tpgyw/file/2026FY/QAN_FY26_Investor_Presentation.pdf",
          by: "airline",
        },
      },
      {
        // Jetstar is the Qantas Group's own airline (the group's FY26 results
        // report it), and its release is the one group page we could read that
        // names the Qantas supplier.
        fact: "Jetstar said on April 7, 2026 that Viasat, its partner for Wi-Fi on its refreshed 787s, is the same provider used on Qantas flights.",
        asOf: "2026-04-07",
        source: {
          label: "Jetstar newsroom",
          url: "https://newsroom.jetstar.com/jetstars-787-dreamliner-has-had-a-glow-up-and-is-ready-to-takeoff-further/",
          by: "airline",
        },
      },
      {
        fact: "Qantas says its Wi-Fi is free across all cabins on Wi-Fi-connected aircraft. Its page lists all its A320s, A321XLRs, A220-300s, A330-200s and 787s as connected, and the majority of its A330-300s and 737-800s. It says A380 installation is in progress and the A319 follows from early 2027.",
        accessed: "2026-12-31",
        goals: [{ by: "2027-04-30" }],
        source: {
          label: "Qantas Wi-Fi page",
          url: "https://www.qantas.com/en-au/onboard/entertainment/wifi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "jetstar",
    name: "Jetstar",
    shortName: "Jetstar",
    iata: "JQ",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Viasat",
    insteadOf: "Viasat satellite Wi-Fi on its refreshed 787 Dreamliners",
    summary:
      "Jetstar chose Viasat for Wi-Fi on its 11 refreshed 787 Dreamliners, whose refit it said on April 7, 2026 would continue through to late-2027: complimentary in Business Class, paid in Economy. Jetstar Wi-Fi can be bought only on refurbished 787s.",
    facts: [
      {
        fact: "Jetstar's first revamped Boeing 787 Dreamliner flew from Melbourne to Phuket on April 7, 2026, and all 11 of its 787 Dreamliners will get the same refit, continuing through to late-2027. Jetstar has partnered with Viasat, the same provider used on Qantas flights, to deliver satellite-enabled Wi-Fi across the refreshed fleet: Business Class passengers get complimentary Streaming-Plus, and Economy customers can buy Wi-Fi on board.",
        asOf: "2026-04-07",
        goals: [{ by: "2027-12-31" }],
        source: {
          label: "Jetstar newsroom",
          url: "https://newsroom.jetstar.com/jetstars-787-dreamliner-has-had-a-glow-up-and-is-ready-to-takeoff-further/",
          by: "airline",
        },
      },
      {
        fact: "In its FY26 results presentation of August 27, 2026, the Qantas Group reported 2 of Jetstar's 11 Boeing 787s reconfigured with new seats, crew rest and Wi-Fi.",
        asOf: "2026-08-27",
        source: {
          label: "Qantas Group FY26 investor presentation",
          url: "https://investor.qantas.com/FormBuilder/_Resource/_module/doLLG5ufYkCyEPjF1tpgyw/file/2026FY/QAN_FY26_Investor_Presentation.pdf",
          by: "airline",
        },
      },
      {
        fact: "Jetstar says Jetstar Wi-Fi can only be purchased on board refurbished 787s.",
        accessed: "2026-11-30",
        source: {
          label: "Jetstar Wi-Fi page",
          url: "https://www.jetstar.com/au/en/flights/jetstar-wi-fi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "china-airlines",
    name: "China Airlines",
    shortName: "China Airlines",
    iata: "CI",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    insteadOf:
      "Free Wi-Fi on its 777, A350 and A321neo aircraft, from Panasonic on the 777 and A350, and Viasat on the A321neo and the A350s on its Amsterdam and Singapore routes",
    summary:
      "China Airlines offers free Wi-Fi on its 777, A350 and A321neo aircraft, though not on certain A350 and A321neo flights: unlimited browsing in Premium Business and Premium Economy, free messaging in Economy. It names Panasonic and Viasat as its providers.",
    facts: [
      {
        fact: "China Airlines said it would begin giving travelers in all cabin classes free Internet access or messaging service on all routes flown by its 777, A350 and A321neo aircraft from August 1, 2025, the first Taiwanese carrier to do so. Premium Business and Premium Economy travelers get unlimited web browsing, Economy travelers free messaging, and Dynasty Flyer Paragon, Emerald and Gold members unlimited browsing in any cabin.",
        asOf: "2025-07-09",
        goals: [
          {
            by: "2025-08-01",
            since:
              "China Airlines' Wi-Fi page, read November 30, 2026, says Wi-Fi Onboard is available on its B777, A350 and A321neo aircraft, though not on certain A350 and A321neo flights.",
          },
        ],
        source: {
          label: "China Airlines press release",
          url: "https://www.china-airlines.com/nl/en/about-china-airlines/media/news/20250709.html",
          by: "airline",
        },
      },
      {
        // The release above only promised the service; this page shows it
        // running, and is where China Airlines names its providers.
        fact: "China Airlines says Wi-Fi Onboard is available on its B777, A350 and A321neo aircraft across long-haul and regional routes, though not on certain A350 and A321neo flights: Premium Business and Premium Economy get unlimited browsing, and Economy free messaging. It names the service provider by aircraft type: Panasonic for the A350 and B777, and Viasat for the A321neo and for A350 flights on the Amsterdam (CI73/CI74) and Singapore (CI753/754) routes.",
        accessed: "2026-11-30",
        source: {
          label: "China Airlines Wi-Fi page",
          url: "https://www.china-airlines.com/us/en/prepare-for-the-fly/In-flight/wifi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "malaysia-airlines",
    name: "Malaysia Airlines",
    shortName: "Malaysia Airlines",
    iata: "MH",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    insteadOf:
      "MHconnect Wi-Fi, free for messaging and social media apps, on all A350-900s, A330-900s and Boeing 737-8s and selected A330s",
    summary:
      "Malaysia Airlines gives unlimited complimentary MHconnect Wi-Fi for messaging and social media apps on all its A350-900s, A330-900s and Boeing 737-8s and selected A330s. Free Wi-Fi for every cabin began on November 1, 2023.",
    facts: [
      {
        fact: "Malaysia Airlines said it would provide unlimited complimentary Wi-Fi to all passengers on selected widebody aircraft from November 1, 2023, regardless of cabin class or loyalty tier, starting with 20 aircraft (six A350-900s, nine A330-300s and five A330-200s) and then selected narrowbody aircraft in phases.",
        asOf: "2023-10-31",
        source: {
          label: "Malaysia Airlines news release",
          url: "https://www.malaysiaairlines.com/au/en/mh-media-centre/news-releases/2023/free-wi-fi-across.html",
          by: "airline",
        },
      },
      {
        fact: "Malaysia Airlines says MHconnect is available on all A350-900, A330-900 and Boeing 737-8 aircraft and selected A330-300 and A330-200 aircraft, with unlimited complimentary Wi-Fi for messaging and social media apps from Business Suite to Economy Class, and paid MHconnect packages on board.",
        accessed: "2026-11-30",
        source: {
          label: "Malaysia Airlines Wi-Fi page",
          url: "https://www.malaysiaairlines.com/us/en/experience/in-flight-offerings/wi-fi.html",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "finnair",
    name: "Finnair",
    shortName: "Finnair",
    iata: "AY",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    insteadOf:
      "Wi-Fi packages on long-haul and short-haul flights, complimentary for Finnair Plus Silver, Gold and Platinum members",
    summary:
      "Finnair Wi-Fi is complimentary for Finnair Plus Silver, Gold and Platinum members on every long-haul flight; others buy a package. Every Finnair Plus member can message free on A321, A320 and A319 flights.",
    facts: [
      {
        // The page names no supplier, so neither does this.
        fact: "Finnair offers internet packages for its long-haul and short-haul flights. Finnair Plus Silver, Gold, Platinum and Platinum Lumo members get a complimentary full-flight Browse package on all long-haul flights and on short-haul flights with A350 and A330 aircraft. On short-haul flights with A321, A320 and A319 aircraft, Finnair Plus Basic members get a complimentary full-flight Message package and the higher tiers a full-flight Stream package. Finnair Business Classic and Business Flex tickets carry the same package benefits.",
        accessed: "2026-11-30",
        source: {
          label: "Finnair Wi-Fi page",
          url: "https://www.finnair.com/en/in-flight-entertainment-and-wi-fi/wi-fi",
          by: "airline",
        },
      },
      {
        // Finnair's own release, as its wire service carries it. It speaks of
        // the 18 new E195-E2s alone: it names no supplier for the aircraft
        // flying today, and does not mention Starlink, so the entry stays
        // "No Starlink deal announced" and this is no "chose" for the airline.
        // The arrival of the jets was ahead when it was said, so it is worded
        // as then scheduled and carries its last day as a goal.
        fact: "Finnair said on November 2, 2026 that it had selected SES to deliver in-flight internet connectivity for its 18 new Embraer E195-E2 aircraft, which were then scheduled to join the Finnair fleet starting in Q3 2027 and to operate on Finnair's European flights. Finnair said SES uses OneWeb Low Earth Orbit (LEO) satellites together with SES geostationary (GEO) satellite capacity.",
        asOf: "2026-11-02",
        goals: [{ by: "2027-09-30" }],
        source: {
          label: "Finnair press release",
          url: "https://news.cision.com/finnair/r/finnair-chooses-ses-for-home-like-internet-connectivity-onboard-its-e195-e2-aircraft,c4418345",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "tap-air-portugal",
    name: "TAP Air Portugal",
    shortName: "TAP Air Portugal",
    iata: "TP",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    aliases: ["tap"],
    insteadOf: "Wi-Fi on its A330neo and A321LR neo aircraft, with free messaging",
    summary:
      "TAP Air Portugal offers Wi-Fi with free messaging on its A330neo and A321LR neo aircraft. Browsing packages run for 1 hour, 3 hours or the full flight.",
    facts: [
      {
        // The page names no supplier, prices no package, and doesn't say
        // which packages are paid beyond calling messaging free.
        fact: "TAP says that on its A330neo and A321LR neo aircraft passengers can stay connected. Its Wi-Fi offers Free Messaging on apps like iMessage, Facebook Messenger and WhatsApp, and Light (1 hour), Premium (3 hours) and Full Flight packages to browse the internet and social media.",
        accessed: "2026-11-30",
        source: {
          label: "TAP Air Portugal Wi-Fi page",
          url: "https://www.flytap.com/en-us/on-board/wi-fi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "lot-polish-airlines",
    name: "LOT Polish Airlines",
    shortName: "LOT Polish Airlines",
    iata: "LO",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Viasat Amara",
    aliases: ["lot"],
    insteadOf:
      "Viasat Amara, launched on its first 787-9 Dreamliner in March 2026 and coming to more of its 787s",
    summary:
      "LOT Polish Airlines chose Viasat Amara for its Wi-Fi, first on a 787-9 Dreamliner in March 2026, to be introduced gradually on more of its 787s. Business Class passengers get it free.",
    facts: [
      {
        fact: "LOT Polish Airlines launched Wi-Fi on its first Boeing 787-9 Dreamliner (SP-LSA), supplied by Viasat's next-generation solution, Viasat Amara, and said on March 6, 2026 that it would be offered on two more aircraft by the end of April 2026 and introduced gradually on additional aircraft from its 787 fleet. LOT said it chose a partner with well-established experience in aviation.",
        asOf: "2026-03-06",
        goals: [
          {
            by: "2026-04-30",
            since:
              "LOT's Wi-Fi page, read December 4, 2026, names only SP-LSA as having the service and says it will gradually be introduced on additional aircraft.",
          },
        ],
        source: {
          label: "LOT Polish Airlines press office",
          url: "https://pressoffice.lot.com/449219-lot-polish-airlines-commences-the-process-of-equipping-its-aircraft-with-in-flight-wi-fi",
          by: "airline",
        },
      },
      {
        // LOT's own page, undated: it still names one aircraft.
        fact: 'LOT\'s Wi-Fi page says the service "is now available on the first of our Boeing 787-9 Dreamliners, registered SP-LSA, and will gradually be introduced on board additional aircraft."',
        accessed: "2026-12-04",
        source: {
          label: "LOT (Wi-Fi on board page)",
          url: "https://www.lot.com/fr/en/explore/about-lot/lot-initiatives/wifi-on-board",
          by: "airline",
        },
      },
      {
        fact: "LOT offers two paid Wi-Fi packages, Chat ($7) for instant messaging and Streaming ($29) for browsing, video and working online. Complimentary access goes to LOT Business Class passengers and to members of the Miles & More programme from select airlines who hold specific statuses, regardless of travel class.",
        asOf: "2026-03-06",
        source: {
          label: "LOT Polish Airlines press office",
          url: "https://pressoffice.lot.com/449219-lot-polish-airlines-commences-the-process-of-equipping-its-aircraft-with-in-flight-wi-fi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "ethiopian-airlines",
    name: "Ethiopian Airlines",
    shortName: "Ethiopian Airlines",
    iata: "ET",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    aliases: ["ethiopian"],
    insteadOf:
      "ShebaSkyConnect Wi-Fi from Thales, SITA and Collins Aerospace on all its A350s, with most 777s and 787s being equipped",
    summary:
      "Ethiopian Airlines' ShebaSkyConnect Wi-Fi is on all its A350s, and most of its 777s and 787s are being equipped. It is free for Business Class travelers; others can buy passes from 5 USD for an hour.",
    facts: [
      {
        fact: "Ethiopian Airlines says all its A350s have ShebaSkyConnect Wi-Fi and most of its 777s and 787s are being equipped, so a flight on an A350, a 777 or most 787s has a high chance of it. The service is provided by its partners Thales Avionics, SITA FOR AIRCRAFT and Collins Aerospace over a satellite link. Wi-Fi is free for Business Class travelers, Platinum ShebaMiles members get a complimentary 1-hour package, and passes cost 5 USD for 1 hour, 10 USD for 2 hours and 25 USD for the full flight.",
        accessed: "2026-11-30",
        source: {
          label: "Ethiopian Airlines Wi-Fi page",
          url: "https://www.ethiopianairlines.com/us/services/add-on-services/on-board-wifi",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "vietnam-airlines",
    name: "Vietnam Airlines",
    shortName: "Vietnam Airlines",
    iata: "VN",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    insteadOf: "LotusConnect Wi-Fi on select A350s, with 15 minutes of free messaging",
    summary:
      "Vietnam Airlines offers LotusConnect Wi-Fi on select Airbus A350s, with 15 minutes of free messaging for every passenger. Paid plans, except on domestic routes, add full-flight messaging and internet.",
    facts: [
      {
        // The page names no supplier.
        fact: "Vietnam Airlines says passengers can use its in-flight internet on select Airbus A350 aircraft, on a network called LotusConnect. Every passenger gets 15 minutes of free messaging on domestic and international flights, with paid plans, except on domestic routes, for messaging for the entire flight and for internet access by the hour or for the full flight.",
        accessed: "2026-12-31",
        source: {
          label: "Vietnam Airlines Wi-Fi page",
          url: "https://www.vietnamairlines.com/us/en/experience/wifi-onboard",
          by: "airline",
        },
      },
    ],
  },
  // The entries from here to the end were picked by size, not by measured
  // demand: the largest airlines by passengers carried that this list lacked,
  // each with dated words of its own that opened. None of their sources
  // mentions Starlink.
  {
    slug: "norwegian",
    name: "Norwegian Air Shuttle",
    shortName: "Norwegian",
    titleName: "Norwegian Air",
    iata: "DY",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Anuvu",
    aliases: ["norwegian-air", "norwegian-air-shuttle"],
    insteadOf:
      "High-speed Wi-Fi from Anuvu, chosen in April 2023 for its new aircraft deliveries and then the rest of its fleet",
    summary:
      "Norwegian chose Anuvu in April 2023 to supply new high-speed Wi-Fi, to be installed on its new aircraft deliveries and rolled out gradually across the fleet.",
    facts: [
      {
        // The release's closing "about Norwegian" lines were rewritten later
        // (they give 2025 figures), so nothing here is taken from them.
        fact: "Norwegian renewed its partnership with Anuvu and said it had chosen Anuvu to provide new high-speed Wi-Fi on board its fleet, at speeds up to twenty times faster than what was then available. Norwegian expected, in April 2023, to start rolling out the new solution within the next year: it is to be installed on Norwegian's new aircraft deliveries in the years to come and gradually rolled out across the fleet.",
        asOf: "2023-04-20",
        // "Within the next year" is the release's, and reads as twelve months
        // or as 2024: no month of ours is typed, the words sit beside the
        // month they were said in, and the goal is read late, to the end of
        // 2024, by when either reading is over.
        goals: [{ by: "2024-12-31" }],
        source: {
          label: "Norwegian press release",
          url: "https://media.uk.norwegian.com/pressreleases/norwegian-signs-agreement-to-improve-onboard-wifi-service-3247547",
          by: "airline",
        },
      },
    ],
  },
  {
    slug: "tui",
    name: "TUI Airline",
    shortName: "TUI",
    titleName: "TUI Airline",
    iata: "BY",
    status: "not_starlink",
    negative: "unannounced",
    statusLabel: "No Starlink deal announced",
    aliases: ["tui-airline", "tui-airways", "tui-fly"],
    insteadOf:
      "An inflight platform with paid WhatsApp messaging over the Iridium Certus network, on 59 short- and medium-haul Boeing aircraft in July 2025",
    summary:
      "TUI Airline's inflight platform offers paid WhatsApp messaging over the Iridium Certus network and was on 59 short- and medium-haul Boeing aircraft in July 2025. TUI Airline said then that it was exploring high-speed connectivity.",
    facts: [
      {
        // The release never says "Wi-Fi", names no aircraft type beyond
        // "Boeing" and no single TUI airline, so neither does this.
        fact: "TUI Airline's new inflight platform, used on a passenger's own smartphone or tablet, was available on 59 short- and medium-haul Boeing aircraft, with another 15 planes to be equipped later in 2025. TUI said it was the first airline worldwide to enable WhatsApp messaging during flights via the Iridium Certus network, bookable by the hour or for the entire flight, with other messaging services like iMessage to be integrated in the months from July 2025.",
        asOf: "2025-07-17",
        // The release's "later this year" and "in the coming months".
        goals: [{ by: "2025-12-31" }],
        source: {
          label: "TUI Group newsroom",
          url: "https://www.tuigroup.com/en/newsroom/news/stream-chat-plan-tui-airline-starts-digital-inflight-experience",
          by: "airline",
        },
      },
      {
        fact: "Access to the platform's movies, series and podcasts costs from €3.90 or £3.35 per device, and WhatsApp messaging starts at €3.50 for one hour or €6.00 for the entire flight, depending on flight duration. TUI Airline's director of inflight services said it was already exploring next steps such as the use of high-speed connectivity; the release calls the platform a narrowband inflight solution.",
        asOf: "2025-07-17",
        source: {
          label: "TUI Group newsroom",
          url: "https://www.tuigroup.com/en/newsroom/news/stream-chat-plan-tui-airline-starts-digital-inflight-experience",
          by: "airline",
        },
      },
    ],
  },
  // The two below rest on a release their supplier, Viasat, issued. Azul's
  // is a joint announcement. In Aeromexico's the airline's own words are
  // its officer's quote alone: the retrofit, the counts and the dates are
  // Viasat's, and each fact, the summary and insteadOf say so.
  {
    slug: "azul",
    name: "Azul Brazilian Airlines",
    shortName: "Azul",
    iata: "AD",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Viasat",
    aliases: ["azul-airlines", "azul-brazilian-airlines", "azul-linhas-aereas"],
    insteadOf:
      "Viasat Ka-band Wi-Fi, which Azul and Viasat say they began providing in Brazil in 2021 and announced in August 2024 for seven new Airbus A330-900neo aircraft",
    summary:
      "Azul and Viasat announced in August 2024, in a joint release that Viasat issued, Viasat's Ka-band Wi-Fi for seven new Airbus A330-900neo aircraft. The release says the two began providing in-flight connectivity in Brazil in 2021.",
    facts: [
      {
        fact: "In a joint release that Viasat issued in August 2024, Azul and Viasat announced that seven aircraft in Azul's new Airbus A330-900neo fleet will be equipped with Viasat's Ka-band in-flight connectivity, with the first aircraft scheduled to enter service the following year. As on Azul's other aircraft types equipped with Viasat's solution, passengers will be able to acquire packages for streaming audio and video, web browsing and messaging. Azul's Chief People and Customer Officer said Azul looked forward to continuing to work closely with Viasat as it builds on its in-flight Wi-Fi experience.",
        asOf: "2024-08-20",
        // The release, dated August 20, 2024, says "next year" and prints no
        // 2025, so no year of ours is typed (the citation check holds a fact
        // to the numbers its source prints): the words sit beside the month
        // they were said in, and the goal reads them as the end of 2025.
        goals: [{ by: "2025-12-31" }],
        source: {
          label: "Azul and Viasat joint release, issued by Viasat (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/azul-entrusts-viasat-to-deliver-advanced-in-flight-connectivity-to-airbus-a330-900neo-fleet-302225743.html",
        },
      },
      {
        fact: "The release says Azul and Viasat are expanding on a collaboration that began providing in-flight connectivity in Brazil in 2021, and that Azul was the first South American airline to select Viasat's in-flight internet service. It adds that Azul is working with Viasat to add ad-supported streaming sessions.",
        asOf: "2024-08-20",
        source: {
          label: "Azul and Viasat joint release, issued by Viasat (PR Newswire)",
          url: "https://www.prnewswire.com/news-releases/azul-entrusts-viasat-to-deliver-advanced-in-flight-connectivity-to-airbus-a330-900neo-fleet-302225743.html",
        },
      },
    ],
  },
  {
    slug: "aeromexico",
    name: "Aeromexico",
    shortName: "Aeromexico",
    iata: "AM",
    status: "not_starlink",
    negative: "chose",
    statusLabel: "Chose Viasat",
    insteadOf:
      "Viasat Wi-Fi, which Viasat says it has provided on certain Aeromexico aircraft since 2018 and was selected in February 2025 to fit on its 17 Boeing 787 aircraft",
    summary:
      "Viasat said in February 2025 that Aeromexico had selected it to retrofit its 17 Boeing 787 aircraft with new in-flight Wi-Fi, and that it has provided connectivity on certain Aeromexico aircraft since 2018. An Aeromexico officer called Viasat a trusted provider for the airline.",
    facts: [
      {
        fact: "Viasat announced that Aeromexico selected it to retrofit the airline's Boeing 787 fleet, 17 aircraft (eight 787-8s and nine 787-9s), with Viasat's in-flight Wi-Fi, replacing the current system. Viasat said the 787-8s are to be equipped first, with the first Viasat-equipped aircraft set to enter service later in 2025, and that it has provided in-flight connectivity on certain Aeromexico aircraft since 2018.",
        asOf: "2025-02-20",
        goals: [{ by: "2025-12-31" }],
        source: {
          label: "Viasat press release",
          url: "https://www.viasat.com/news/latest-news/aviation/2025/aeromexico-selects-viasat-to-upgrade-in-flight-connectivity/",
        },
      },
      {
        fact: "An Aeromexico executive vice president said in the release that Viasat is a trusted provider for Aeromexico and that the airline looks forward to continuing to work together to bring high-quality in-flight Wi-Fi to its customers. Viasat's release adds that Aeromexico uses the Viasat Ads platform to offer passengers free, ad-supported connectivity sessions.",
        asOf: "2025-02-20",
        source: {
          label: "Viasat press release",
          url: "https://www.viasat.com/news/latest-news/aviation/2025/aeromexico-selects-viasat-to-upgrade-in-flight-connectivity/",
        },
      },
    ],
  },
];

const bySlug = new Map<string, AirlineFactsEntry>();
const aliasToSlug = new Map<string, string>();
for (const entry of AIRLINE_FACTS) {
  bySlug.set(entry.slug, entry);
  for (const alias of entry.aliases ?? []) aliasToSlug.set(alias, entry.slug);
}

export function factsBySlug(slug: string): AirlineFactsEntry | null {
  return bySlug.get(slug) ?? null;
}

/** Canonical slug for an alias (constituent brand, etc.); null when unknown. */
export function factsAliasTarget(slug: string): string | null {
  return aliasToSlug.get(slug) ?? null;
}

export function factsForCode(code: string): AirlineFactsEntry | null {
  return AIRLINE_FACTS.find((e) => e.trackedCode === code) ?? null;
}

export interface AirlineOwnCount {
  count: number;
  /** The fact's own date. Printed beside the count wherever it shows. */
  asOf: string;
  sourceLabel: string;
  url: string;
  /** The publisher that reported the airline's figure, when `url` is that
   * publisher's page and not the airline's own. Named in every credit. */
  reportedBy?: string;
}

/** The airline's own newest fleet-wide count, from the current dated fact that
 * states one. A superseded fact never answers: once a later fact replaces its
 * figures, the airline has no count here until that later fact carries one. */
export function airlineOwnCount(code: string): AirlineOwnCount | null {
  const fact = (factsForCode(code)?.facts ?? [])
    .filter((f) => !f.superseded && f.asOf && f.officialFleetCount !== undefined)
    .sort((a, b) => (b.asOf as string).localeCompare(a.asOf as string))[0];
  if (!fact?.asOf || fact.officialFleetCount === undefined) return null;
  return {
    count: fact.officialFleetCount,
    asOf: fact.asOf,
    sourceLabel: fact.source.label,
    url: fact.source.url,
    ...(fact.source.secondHand ? { reportedBy: fact.source.label } : {}),
  };
}

/** The airline's own per-type counts added up, from its newest current dated
 * fact that states them (Alaska's tracker: 93 E175s, 12 737-8 MAX). Only ever a
 * check on a count tracked here: no source states this total, so it is never
 * printed as the airline's figure the way `airlineOwnCount` is. */
export function airlineOwnTypeTotal(code: string): { total: number; asOf: string } | null {
  const fact = (factsForCode(code)?.facts ?? [])
    .filter((f) => !f.superseded && f.asOf && f.officialCounts)
    .sort((a, b) => (b.asOf as string).localeCompare(a.asOf as string))[0];
  if (!fact?.asOf || !fact.officialCounts) return null;
  const total = Object.values(fact.officialCounts).reduce((sum, n) => sum + n, 0);
  return { total, asOf: fact.asOf };
}

export interface AirlineOwnTypeSum extends AirlineOwnCount {
  /** The counts the source states, one per wholly fitted type. `count` is
   * their sum, which the source does not state. */
  parts: ReadonlyArray<{ name: string; count: number }>;
  /** Who states the parts, as a sentence credits them. */
  by: string;
}

/** The airline's wholly fitted types added up, from its newest current dated
 * fact that states any. A type the fact doesn't call complete adds nothing,
 * and with no such type there is no sum. */
export function airlineOwnTypeSum(code: string): AirlineOwnTypeSum | null {
  const fact = (factsForCode(code)?.facts ?? [])
    .filter((f) => !f.superseded && f.asOf && f.wholeTypes?.types.some((t) => t.count > 0))
    .sort((a, b) => (b.asOf as string).localeCompare(a.asOf as string))[0];
  if (!fact?.asOf || !fact.wholeTypes) return null;
  const parts = fact.wholeTypes.types.filter((t) => t.count > 0);
  return {
    count: parts.reduce((sum, t) => sum + t.count, 0),
    parts,
    by: fact.wholeTypes.by,
    asOf: fact.asOf,
    sourceLabel: fact.source.label,
    url: fact.source.url,
  };
}

/** The fact named by a superseded fact's `replacedBy`; null when it names none. */
export function replacingFact(entry: AirlineFactsEntry, fact: RolloutFact): RolloutFact | null {
  const r = fact.replacedBy;
  if (!r) return null;
  return entry.facts.find((f) => f.asOf === r.asOf && f.fact.startsWith(r.opens)) ?? null;
}

/** How many airlines stand where, by status. `flying` is the hub home's
 * "flying or installing" count; every page that prints that count takes it
 * from here, so two pages never count the same roster two ways. */
export function rolloutTally(entries: readonly Pick<AirlineFactsEntry, "status">[]): {
  total: number;
  flying: number;
  announced: number;
  trial: number;
  notStarlink: number;
} {
  const n = (s: RolloutFactsStatus) => entries.filter((e) => e.status === s).length;
  return {
    total: entries.length,
    flying: n("installing") + n("complete"),
    announced: n("announced"),
    trial: n("trial"),
    notStarlink: n("not_starlink"),
  };
}

/** Entries with no tail-level tracking — the content-only part of the roster. */
export function contentOnlyFacts(): AirlineFactsEntry[] {
  return AIRLINE_FACTS.filter((e) => !e.trackedCode);
}

/** A fact's words as one hash: everything a reader of the fact's row sees, so
 * not `accessed`, and not `statedCount`, which names a number those words
 * already state.
 * A re-read keeps it; a reworded fact gets a new one. IndexNow tells changed
 * facts apart by it, and read-fact-entries.ts keys on it. */
export function factHash(fact: RolloutFact): string {
  // `goals` reads the fact's own dates and changes none of its words.
  const { accessed: _accessed, statedCount: _statedCount, goals: _goals, ...shown } = fact;
  return createHash("sha1").update(JSON.stringify(shown)).digest("hex").slice(0, 16);
}

/** The day a fact's words entered this file: the source's own date, or for a
 * fact read from an undated page the day recorded for those words in
 * read-fact-entries.ts. Never `accessed`, which a re-read moves. Empty for a
 * read fact with no recorded day, which then dates nothing. */
function enteredOn(entry: AirlineFactsEntry, fact: RolloutFact): string {
  return fact.asOf ?? READ_FACT_ENTERED[entry.slug]?.[factHash(fact)] ?? "";
}

/** The fact that entered an entry last. On one day a source-dated fact leads,
 * so a read never relabels a date the airline itself gave. */
function newestFact(entry: AirlineFactsEntry): { fact: RolloutFact; date: string } | undefined {
  let lead: { fact: RolloutFact; date: string } | undefined;
  for (const fact of entry.facts) {
    const date = enteredOn(entry, fact);
    if (!date) continue;
    if (!lead || date > lead.date || (date === lead.date && fact.asOf && !lead.fact.asOf)) {
      lead = { fact, date };
    }
  }
  return lead;
}

/** The date an entry's content last changed: that of the fact that entered it
 * last, a fact read from an undated page included. The one date behind the
 * page's stamp, its lastmod and dateModified, its llms.txt line and its link
 * preview. It moves only when a fact with new words is stored, never with the
 * request clock and never for a re-read that found the same words. */
export function latestFactDate(entry: AirlineFactsEntry): string {
  return newestFact(entry)?.date ?? "";
}

/** Newest date a source itself gives across an entry's facts; empty when every
 * fact rests on an undated page. For sentences that name "the date of our
 * newest airline source", which a read of an undated page is not. */
export function latestSourceDate(entry: AirlineFactsEntry): string {
  return newest(entry.facts.map((f) => f.asOf));
}

function newest(dates: Array<string | undefined>): string {
  return (
    dates
      .filter((d): d is string => Boolean(d))
      .sort()
      .at(-1) ?? ""
  );
}

/** How one fact is stamped: a dated claim reads "as of", a claim resting on an
 * undated evergreen source reads "checked" — the reader can tell them apart. */
export function factStamp(fact: Pick<RolloutFact, "asOf" | "accessed">):
  | { label: "as of"; date: string }
  | {
      label: "checked";
      date: string;
    } {
  return fact.asOf
    ? { label: "as of", date: fact.asOf }
    : { label: "checked", date: fact.accessed as string };
}

/** The entry's visible freshness stamp: `latestFactDate`, worded by what that
 * date is. "updated" where the newest fact carries its source's own date;
 * "checked" where it is one we read from an undated page, so the stamp never
 * says an airline published something on the day we looked. */
export function factsStamp(entry: AirlineFactsEntry): {
  label: "updated" | "checked";
  date: string;
} {
  const lead = newestFact(entry);
  if (lead) return { label: lead.fact.asOf ? "updated" : "checked", date: lead.date };
  // No fact has an entry day (a test holds that none is left so). The stamp
  // still resolves, to the last read, and the entry publishes no lastmod.
  return { label: "checked", date: newest(entry.facts.map((f) => f.accessed)) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-08-21" → "Aug 21, 2026"; "2025-11" → "Nov 2025". Month-precision
 * inputs stay month-precision — never invent a day the source doesn't give. */
export function formatFactDate(asOf: string): string {
  const [y, m, d] = asOf.split("-");
  const month = MONTHS[Number.parseInt(m, 10) - 1];
  if (!month) return asOf;
  return d ? `${month} ${Number.parseInt(d, 10)}, ${y}` : `${month} ${y}`;
}

// ── Rollout timelines (/timeline) ────────────────────────────────────────────
// Held to the same rule as AIRLINE_FACTS, and checked by the same verifier:
// `fact` may say only what `source.url` says. `source.published` is the
// document's own dateline, which is not always the milestone's date — United
// dated its first passenger flight only after the fact, in a later release.

export interface TimelineSource {
  label: string;
  url: string;
  /** The source document's dateline, YYYY-MM-DD. */
  published: string;
}

export interface TimelineMilestone {
  /** When it happened: YYYY-MM-DD, or YYYY-MM when the source gives only the month. */
  date: string;
  title: string;
  fact: string;
  source: TimelineSource;
  /** Where the fact gives the airline's own count for the day of one of its
   * stated counts (United's for the end of 2026): that target's label
   * (airlines/targets.ts) and the count in the fact's own words ("more than
   * 850 aircraft"). This is the one place it is entered. From the fact's date
   * every sentence on how the target came out gives it in front of our count
   * (target-words.ts), the note that we hold no such statement gives it
   * instead (fact-goal.ts), and the pace page's head stops stating our count
   * for that day. Only on a fact dated after the target's day, and never for
   * a count that the airline gives for a later day ("now on 870"). */
  figureFor?: { target: string; words: string };
}

/** A stated goal, kept apart from milestones so a plan never reads as done. */
export interface TimelineTarget {
  /** The date in the statement's own words ("End of 2026", "Summer 2027"). */
  when: string;
  /** The last day those words cover, YYYY-MM-DD. Once that day is over the
   * row leaves "What's next": a date in words alone stayed there for good.
   * A season is read to its last day, as outlook/published.ts reads it. */
  by: string;
  fact: string;
  source: TimelineSource;
  /** The label of the stated target (airlines/targets.ts) this row repeats,
   * where it is one we count toward: a passed row then gives our count on
   * its day. Without one, the row says we hold no count for it. */
  counted?: string;
  /** The part of the fleet the row is about, where it is one the list stored
   * as a year closed can count: a passed row then gives that count. Read only
   * for a row due on 31 December, the one day such a list stands for. */
  part?: { body: BodyClass; noun: string };
}

export interface RolloutTimeline {
  milestones: TimelineMilestone[];
  targets: TimelineTarget[];
}

const UA_TIMELINE_SOURCES = {
  faaCertE175: {
    label: "United",
    url: "https://united.mediaroom.com/2025-03-31-United-Receives-FAA-Certification-on-Starlink-Aircraft-and-Schedules-First-Commercial-Flight-for-May-2025",
    published: "2025-03-31",
  },
  faaCert737: {
    label: "United",
    url: "https://united.mediaroom.com/2025-09-26-United-Receives-FAA-Certification-for-First-Starlink-Equipped-Mainline-Aircraft",
    published: "2025-09-26",
  },
  firstMainlineFlight: {
    label: "Aerospace Global News",
    url: "https://aerospaceglobalnews.com/news/united-starlink-wifi-first-mainline-flight/",
    published: "2025-10-16",
  },
  regional300: {
    label: "United",
    url: "https://united.mediaroom.com/2026-02-02-United-Spotlights-Starlink-Wi-Fi-in-New-Big-Game-Ad-as-Airline-Completes-Installation-on-300-Regional-Aircraft",
    published: "2026-02-02",
  },
  // The article embeds United's X post of May 28: "By the end of this year, we
  // expect that 880+…".
  mediasat880: {
    label: "@united on X, quoted by Mediasat (in Ukrainian)",
    url: "https://mediasat.info/uk/2026/05/29/united-airlines-do-kinczya-2026-roku-vstanovyt-starlink-na-880-litakiv/",
    published: "2026-05-29",
  },
  firstWidebodyFlight: {
    label: "United",
    url: "https://www.prnewswire.com/news-releases/united-accelerates-starlink-wi-fi-rollout-with-first-widebody-transatlantic-flight-302806746.html",
    published: "2026-06-22",
  },
  dish560: {
    label: "United",
    url: "https://www.prnewswire.com/news-releases/united-teams-up-with-dish-to-broadcast-professional-and-college-football-games-live-on-starlink-enabled-seatback-screens-302882330.html",
    by: "airline",
    published: "2026-09-17",
  },
  x880: {
    label: "@united on X",
    url: "https://x.com/united/status/2106516734148562984",
    published: "2026-10-03",
  },
  q3y2026: {
    label: "United Q3 2026 results",
    url: "https://www.prnewswire.com/news-releases/united-delivers-record-17-revenue-growth-in-q3-and-expects-record-q4-revenue-growth-underpinned-by-accelerating-customer-investments-302914552.html",
    published: "2026-10-20",
  },
  dailyFlights: {
    label: "United",
    url: "https://www.prnewswire.com/news-releases/more-than-half-of-uniteds-daily-flights-now-have-starlink-in-time-for-thanksgiving-travel-302937787.html",
    published: "2026-11-12",
  },
  halfOfPlanes: {
    label: "United",
    url: "https://www.prnewswire.com/news-releases/uniteds-most-premium-regional-jet-takes-flight-this-month-302969689.html",
    published: "2026-12-16",
  },
  firstCrj450Flight: {
    label: "TravelHost (Yahoo Travel)",
    url: "https://travel.yahoo.com/flights/articles/united-launches-41-seat-chicago-013300677.html",
    published: "2026-12-23",
  },
  q2y2026: {
    label: "United Q2 2026 results",
    url: "https://www.prnewswire.com/news-releases/united-posts-q2-results-above-wall-street-expectations-and-raises-full-year-2026-adjusted-eps-guidance-despite-a-nearly-6-billion-increase-in-anticipated-fuel-costs-302826793.html",
    published: "2026-07-15",
  },
} as const;

/** Keyed by registry code; an airline without an entry has no /timeline.
 * Milestones stay chronological. */
export const ROLLOUT_TIMELINES: Partial<Record<KnownAirlineCode, RolloutTimeline>> = {
  UA: {
    milestones: [
      {
        date: "2025-03-31",
        title: "FAA certifies Starlink on the E175",
        fact: "The FAA issued a Supplemental Type Certificate for Starlink on the Embraer 175, with 40 regional jet installs planned each month.",
        source: UA_TIMELINE_SOURCES.faaCertE175,
      },
      {
        date: "2025-05",
        title: "First passenger flight",
        fact: "United's first Starlink passenger flight was on an Embraer 175 regional aircraft in May 2025.",
        source: UA_TIMELINE_SOURCES.faaCert737,
      },
      {
        date: "2025-09-26",
        title: "First mainline type certified",
        fact: "The FAA approved the Starlink Supplemental Type Certificate amendment for United's Boeing 737-800.",
        source: UA_TIMELINE_SOURCES.faaCert737,
      },
      {
        date: "2025-10-15",
        title: "First mainline flight",
        fact: "United flight 2940, a Boeing 737-800 from Newark/New York to Houston, was United's first mainline flight with Starlink.",
        source: UA_TIMELINE_SOURCES.firstMainlineFlight,
      },
      {
        date: "2026-02-02",
        title: "300+ regional aircraft equipped",
        fact: "Most of the two-cabin regional fleet, more than 300 aircraft, had Starlink in less than a year.",
        source: UA_TIMELINE_SOURCES.regional300,
      },
      {
        date: "2026-02-02",
        title: "End-of-2026 target: more than 800 aircraft",
        fact: "United said it expected to equip more than 500 mainline aircraft by the end of 2026, bringing its total with Starlink to more than 800.",
        source: UA_TIMELINE_SOURCES.regional300,
      },
      {
        date: "2026-05-28",
        title: "End-of-2026 target: 880+ aircraft",
        fact: "United said on X that it expected 880+ aircraft to have Starlink by the end of 2026.",
        source: UA_TIMELINE_SOURCES.mediasat880,
      },
      {
        date: "2026-06-22",
        title: "First widebody flight",
        fact: "United flight 14, a Boeing 777-200 from Newark/New York to London, was the first widebody customer flight with Starlink.",
        source: UA_TIMELINE_SOURCES.firstWidebodyFlight,
      },
      {
        date: "2026-07-15",
        title: "450 aircraft equipped",
        fact: "United reported Starlink installed on 450 mainline and United Express aircraft, and said it expected nearly 1,000 by the end of 2026.",
        source: UA_TIMELINE_SOURCES.q2y2026,
      },
      {
        date: "2026-09-17",
        title: "560+ aircraft equipped",
        fact: "United said Starlink was active on more than 560 mainline and United Express aircraft.",
        source: UA_TIMELINE_SOURCES.dish560,
      },
      {
        date: "2026-10-03",
        title: "End-of-2026 target cut to 880+ (from nearly 1,000)",
        fact: "United said it would have more than 880 aircraft equipped with Starlink by the end of 2026.",
        source: UA_TIMELINE_SOURCES.x880,
      },
      {
        date: "2026-10-20",
        title: "640+ aircraft equipped",
        fact: "United said Starlink was installed on more than 640 aircraft and available on about half of all United flights, including regional flights.",
        source: UA_TIMELINE_SOURCES.q3y2026,
      },
      {
        date: "2026-11-12",
        title: "More than half of daily flights",
        fact: "United said Starlink was available on more than half of its daily flights.",
        source: UA_TIMELINE_SOURCES.dailyFlights,
      },
      {
        date: "2026-12-16",
        title: "More than half of its planes",
        fact: "United said more than half of its planes had Starlink.",
        source: UA_TIMELINE_SOURCES.halfOfPlanes,
      },
      {
        date: "2026-12-18",
        title: "First CRJ450 flight",
        fact: "United's CRJ450, a CRJ200 rebuilt with Starlink, first carried passengers, from Chicago O'Hare to South Bend.",
        source: UA_TIMELINE_SOURCES.firstCrj450Flight,
      },
    ],
    targets: [
      {
        when: "End of 2026",
        by: "2026-12-31",
        fact: "More than 880 aircraft equipped with Starlink.",
        source: UA_TIMELINE_SOURCES.x880,
        counted: "More than 880 aircraft equipped",
      },
      {
        when: "End of 2026",
        by: "2026-12-31",
        fact: "Nearly 64% of daily flights.",
        source: UA_TIMELINE_SOURCES.dailyFlights,
      },
      {
        when: "End of 2026",
        by: "2026-12-31",
        fact: "Nearly 60 widebodies.",
        source: UA_TIMELINE_SOURCES.firstWidebodyFlight,
        part: { body: "widebody", noun: "widebodies" },
      },
      {
        when: "June 1, 2027",
        by: "2027-06-01",
        fact: "Starlink on 87% of flights, United Express included.",
        source: UA_TIMELINE_SOURCES.q3y2026,
      },
      {
        when: "Summer 2027",
        by: "2027-09-22",
        // The release, dated June 22, 2026, says "by next summer" and prints
        // no 2027: the row's date is our reading of it, so the fact says
        // whose words they were and when.
        fact: 'The entire widebody fleet, by "next summer" in United\'s words of June 22, 2026.',
        source: UA_TIMELINE_SOURCES.firstWidebodyFlight,
      },
      {
        when: "End of 2027",
        by: "2027-12-31",
        fact: "The whole fleet, mainline and United Express.",
        source: UA_TIMELINE_SOURCES.q2y2026,
        counted: "Entire fleet equipped",
      },
    ],
  },
};

export function rolloutTimeline(code: string): RolloutTimeline | null {
  return (ROLLOUT_TIMELINES as Record<string, RolloutTimeline | undefined>)[code] ?? null;
}

/**
 * The airline's own figure for a stated count's day (`figureFor`), once its
 * date has come: null until such a fact is recorded, and for a fact dated
 * after `nowMs`.
 */
export function airlineFigureFor(
  code: string,
  targetLabel: string,
  nowMs: number
): TimelineMilestone | null {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return (
    rolloutTimeline(code)?.milestones.find(
      (m) => m.figureFor?.target === targetLabel && m.date <= today
    ) ?? null
  );
}

/** That figure as a clause: "United said on Jan 19, 2027 that it had more than
 * 850 aircraft with Starlink on Dec 31, 2026". */
export const ownFigureSaid = (
  airline: string,
  figure: { words: string; statedOn: string },
  day: string
) =>
  `${airline} said on ${formatFactDate(figure.statedOn)} that it had ${figure.words} with Starlink on ${formatFactDate(day)}`;
