/**
 * "Does this plane have Starlink?": the model behind /fleet/{tail}. The answer
 * first, by the one equipped definition, then how we know, what the plane is,
 * and where it flies.
 *
 * Served from the DB only, and every line is one a stored row backs: a fact
 * the tables lack is left off rather than filled in. Flights exist for
 * Starlink planes alone (the updater follows that roster), so a plane without
 * Starlink shows none.
 */

import { aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import { typeGapSentences } from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineConfig,
  VERIFIER_SITE,
  verifierReadsWifi,
} from "../airlines/registry";
import { lastCheckClause } from "../airlines/united-checks";
import { fittingPhrase, pipelinePhrase } from "../components/fleet/pipeline";
import { firstFlightLabel, operatorLabel } from "../components/newly-equipped-page";
import { capitalize, fmt, shortDate, zonedDeparture } from "../components/ui/format";
import type { Tone } from "../components/ui/tone-classes";
import { firstReadNote } from "../database/first-read";
import { listedSentence, listingNote } from "../database/listing-note";
import type { ScopedReader } from "../database/reader";
import { shopExitDay, shopExitNote, shopExitTakenBackNote } from "../database/shop-exit";
import { unixNow } from "../database/sql/windows";
import type {
  TailAnswerKind,
  TailCheck,
  TailFlight,
  TailListingOrigin,
  TailRecord,
} from "../database/tails";
import { TAIL_RECENT_DAYS, tailFlightPair } from "../database/tails";
import type { FleetProgressTailRow } from "../types";
import { routePlannerPath } from "../utils/airport-renames";
import { airportTimezone } from "../utils/airport-tz";
import { article } from "../utils/grammar";
import { stationPhrase } from "../utils/mod-stations";
import { unconfirmedNote, wifiPhrase } from "../utils/reported-reason";
import { utcToday } from "../utils/sheet-mod-note";
import { sheetRowDated } from "../utils/sheet-stamp";
import { siteShowsAircraftNotWifi } from "./check-flight-core";

/** Rows in each flight list; a tail flies six or more legs a day. */
export const TAIL_FLIGHT_ROWS = 12;

/** Airports named under "where it flies". */
const TAIL_AIRPORT_ROWS = 8;

export interface TailFact {
  label: string;
  value: string;
  href?: string;
}

export interface TailFlightRow {
  flight_number: string;
  /** /check-flight/{number}, when that page serves. */
  flightHref: string | null;
  origin: string;
  destination: string | null;
  route: string;
  /** /route-planner/{origin}/{destination}, when that page serves. */
  routeHref: string | null;
  /** "Mon, Nov 23" and "8:15 AM CST", local to the departure airport. */
  day: string;
  time: string;
  departure_time: number;
}

export interface TailPageModel {
  tail: string;
  /** Short airline name ("United"). */
  airline: string;
  kind: TailAnswerKind;
  indexable: boolean;
  /** The one-word answer and its tone. */
  verdict: string;
  tone: Tone;
  /** The answer in a sentence, then the caveat that belongs with it. */
  answer: string;
  note: string | null;
  /** The install pipeline's state for a tail we do not count ("being installed"). */
  installStatus: string | null;
  /** "737 MAX 9", null when no table names the type. */
  typeName: string | null;
  typeHref: string | null;
  evidence: TailFact[];
  plane: TailFact[];
  /** The dated facts in one sentence, for the search snippet. */
  dated: string | null;
  /** The fit line whose local days the page's dates are ("MLB (Melbourne,
   * FL)"), for a plane counted on its shop exit; null where they are UTC. */
  clockStation: string | null;
  /** When the FAA rows were read, for the panel's footnote. */
  faaRead: string | null;
  upcoming: TailFlightRow[];
  upcomingTotal: number;
  recent: TailFlightRow[];
  recentTotal: number;
  recentDays: number;
  /** Where the plane left from over the last `days` days, busiest first. */
  departures: {
    days: number;
    total: number;
    airports: Array<{ airport: string; departures: number; href: string | null }>;
  };
}

interface TailPageOptions {
  /** The type page for a raw aircraft type, when this host serves one. */
  typeHrefFor?: (rawType: string) => string | null;
  /** Flight and route permalinks exist on this host. */
  flightLinks?: boolean;
  routeLinks?: boolean;
  /** Whether /routes/{airport} serves for an airport. */
  airportHref?: (airport: string) => string | null;
  nowSec?: number;
}

/**
 * The clock a tail page dates by. The newly-equipped log names every instant
 * of a plane counted on its shop exit by the fit line's local day
 * (shopExitDay), and its row links here: this page takes the same clock, so
 * one read never reads as two days across that click. Every other plane keeps
 * UTC days. The found day is the listing's for every plane (foundDay), as the
 * log and the open tail file give it.
 */
interface PageClock {
  /** The read's day (YYYY-MM-DD), as firstReadNote takes it; absent in UTC. */
  dayOf?: (sec: number) => string;
  /** "Dec 6, 2026" for an instant. */
  date: (sec: number) => string;
  /** The day the plane went on our list, as the log's "Found" and the tail file give it. */
  found: { day: string; approx: boolean } | null;
  station: string | null;
}

function pageClock(r: TailRecord): PageClock {
  const t = r.shopExitTimeline;
  const found = r.listing?.found ? { day: r.listing.found, approx: r.listing.foundApprox } : null;
  if (!t) return { date: (sec) => shortDate(sec), found, station: null };
  const dayOf = (sec: number) => shopExitDay(t, sec);
  return {
    dayOf,
    date: (sec) => shortDate(dayOf(sec)),
    found,
    station: stationPhrase(t.exit.station),
  };
}

const foundPhrase = (f: { day: string; approx: boolean }) =>
  `${shortDate(f.day)}${f.approx ? " or earlier" : ""}`;

/** A reading as a noun: "Starlink", "Viasat Wi-Fi", "no Wi-Fi". */
const readingLabel = (raw: string) => (/^starlink$/i.test(raw) ? "Starlink" : wifiPhrase(raw));

/**
 * A tail's checks from before the day it began flying as it does now read
 * another jet: a rebuilt tail's, before the airline announced the rebuild, the
 * old type (database.ts rebuiltUnreadNegatives settles nothing on them); an
 * announced Starlink subfleet's, before its service began, the jet before its
 * fit (database.ts preServiceReadSql). So every line that shows one dates it
 * against that day: a "no Wi-Fi" from August is not a read of the jet as it
 * flies now.
 */
function boundaryPhrase(r: TailRecord): { at: number; words: string } | null {
  const boundary = r.checks.before?.boundary;
  if (!boundary) return null;
  const airline = AIRLINES[r.airline]?.shortName ?? r.airline;
  const words =
    boundary.kind === "rebuild"
      ? `${airline} announced the ${boundary.conv.short} rebuild (${shortDate(boundary.conv.announced)})`
      : `the start of ${airline}'s ${boundary.subfleet.name} service (${boundary.subfleet.serviceWords})`;
  return { at: boundary.at, words };
}

const VERDICT: Record<TailAnswerKind, { verdict: string; tone: Tone }> = {
  verified: { verdict: "Yes", tone: "success" },
  listed: { verdict: "Probably", tone: "info" },
  reported: { verdict: "Not confirmed", tone: "warn" },
  observed: { verdict: "Not confirmed", tone: "warn" },
  other: { verdict: "No", tone: "neutral" },
  unchecked: { verdict: "Not checked yet", tone: "neutral" },
};

/**
 * A tail no list names and no verdict of ours settles can still have been
 * checked: "unchecked" is the kind, read from the settled reading alone, while
 * the "Latest check" row reads the log. Where the log holds a check, the
 * answer says what it read, so the page never says both "not checked" and
 * what a check showed.
 */
function verdictFor(r: TailRecord, site: string): { verdict: string; tone: Tone } {
  const yet = lastCheckClause(site) ? "" : " yet";
  if (r.kind !== "unchecked") return VERDICT[r.kind];
  if (!r.checks.last) return { ...VERDICT.unchecked, verdict: `Not checked${yet}` };
  return r.checks.starlink > 0
    ? { verdict: "Not confirmed", tone: "warn" }
    : { verdict: `No Starlink read${yet}`, tone: "neutral" };
}

function uncheckedReadAnswer(r: TailRecord, last: TailCheck, site: string) {
  const which = r.checks.total === 1 ? "Our one check" : "Our latest check";
  const unsettled = r.fleet?.verified_wifi
    ? "."
    : lastCheckClause(site)
      ? ", and our checks did not settle on a reading for it."
      : ", and our checks have not settled on a reading for it yet.";
  return {
    answer: `${which} of ${site} read ${readingLabel(last.wifi_provider)} on ${r.tail}${unsettled}`,
    note: "It is not on any Starlink list we read, so it is not in our count.",
  };
}

/** The provider as what our check read, never as what the plane has, and in
 * the past: the reading can trail an install by days, and the site may not
 * have answered a check since. */
function readingSentence(r: TailRecord, site: string): string {
  if (!r.otherWifi) return "";
  if (lastCheckClause(site)) {
    return ` When we last checked, ${site} showed ${wifiPhrase(r.otherWifi)}.`;
  }
  return /^none$/i.test(r.otherWifi)
    ? ` ${capitalize(site)} listed no Wi-Fi on it.`
    : ` Our check of ${site} read ${wifiPhrase(r.otherWifi)}.`;
}

/**
 * A tail the install pipeline names is in search because of that state, so the
 * state leads its answer instead of a bare "No". "Not verified yet" is for an
 * install the sheet calls finished, "Not yet" for one under way or queued, as
 * on the type pages. Neither is a yes: the tail stays out of the count.
 *
 * The sentences are short on purpose: state, count and reading all have to
 * land inside the search snippet's length, so the mod station stays in the
 * "Install status" row.
 */
const PIPELINE_ANSWER: Record<
  FleetProgressTailRow["state"],
  { verdict: string; tone: Tone; lead: (tail: string) => string; note: string }
> = {
  in_mod: {
    verdict: "Not yet",
    tone: "neutral",
    lead: (tail) => `${tail} is being fitted with Starlink, per the community progress sheet.`,
    note: "This page changes when the community fleet sheet lists the plane with Starlink, or our own check reads it.",
  },
  verification_needed: {
    verdict: "Not verified yet",
    tone: "warn",
    lead: (tail) =>
      `The community progress sheet lists ${tail} as fitted with Starlink, awaiting verification.`,
    note: "An airline's site can take several days to show a new install; this page changes when the community fleet sheet lists the plane with Starlink, or our own check reads it.",
  },
  scheduled: {
    verdict: "Not yet",
    tone: "neutral",
    lead: (tail) => `${tail} is queued for a Starlink install, per the community progress sheet.`,
    note: "This page changes when the community fleet sheet lists the plane with Starlink, or our own check reads it.",
  },
};

/** What a page that waited on our own check can still promise once there is none. */
function installNote(whileChecking: string, site: string): string {
  const last = lastCheckClause(site);
  return last ? `${capitalize(last)}, so we can't confirm the install ourselves.` : whileChecking;
}

/** The pipeline's answer applies where the page would otherwise say "No" or
 * "Not checked yet"; a reported or observed tail keeps its own wording. */
function pipelineAnswer(r: TailRecord) {
  return r.pipeline && (r.kind === "other" || r.kind === "unchecked")
    ? PIPELINE_ANSWER[r.pipeline.state]
    : null;
}

/** A hangar note the sheet is sure of leads the answer the same way, wherever
 * the page would say "No", "Not checked yet" or "Not confirmed": the listing
 * (if any) ran ahead of the install, and the note says where the jet is. */
function fittingAnswer(r: TailRecord) {
  return r.fitting && !r.fitting.unsure && r.kind !== "observed" ? r.fitting : null;
}

/** The page's answer in its few words: the hangar note's, then the pipeline's,
 * then its kind's. Any other page that lists the plane prints these. */
export function tailWord(r: TailRecord, site: string): { verdict: string; tone: Tone } {
  if (fittingAnswer(r)) return { verdict: "Not yet", tone: "neutral" };
  const { verdict, tone } = pipelineAnswer(r) ?? verdictFor(r, site);
  return { verdict, tone };
}

/** What the sheet lists and what our check read, in the sentence its flights give too. */
function contradictedSentence(r: TailRecord, site: string): string {
  const listed = r.sheetListing;
  return unconfirmedNote(
    {
      TailNumber: r.tail,
      observed_wifi: listed?.observed_wifi ?? r.otherWifi,
      settled_wifi: listed?.settled_wifi ?? null,
      last_read_at: listed?.last_read_at ?? null,
      last_read_wifi: listed?.last_read_wifi ?? null,
    },
    site
  );
}

/** After a contradictedSentence, which already gives the day of our last check. */
const someReadStarlink = ({ checks }: TailRecord, last: string | null) =>
  `${fmt(checks.starlink)} of our ${fmt(checks.total)} checks read Starlink on this plane${last ? "" : "; this page changes when they settle on it"}.`;

/**
 * For a listing whose reads "have not settled" while the rows below show a
 * "Settled reading": that row is the roster's verdict on the plane, and the
 * unsettled one is the listing's. Empty when the row is not shown.
 */
function settledRowNote(r: TailRecord, site: string): string {
  const { fleet, listing } = r;
  if (!fleet?.verified_at || !fleet.verified_wifi) return "";
  const listedSec = listing?.found ? Date.parse(`${listing.found}T00:00:00Z`) / 1000 : Number.NaN;
  const reading = `The settled reading below, ${wifiPhrase(fleet.verified_wifi)},`;
  const yet = lastCheckClause(site) ? "" : " yet";
  return fleet.verified_at < listedSec
    ? ` ${reading} was made before we saw the listing.`
    : ` ${reading} is our verdict on the plane; no verdict of ours stands on the listing itself${yet}.`;
}

/**
 * The answer and its note, with a taken-back shop-exit count's correction
 * after the note whichever case the page is in: waiting for a check, under a
 * hangar note or contradicted by another provider, it was in our count once.
 */
function answerFor(
  r: TailRecord,
  site: string,
  nowSec: number
): { answer: string; note: string | null } {
  const shown = caseAnswer(r, site, nowSec);
  const exit = r.reported?.shop_exit_taken_back;
  if (!exit) return shown;
  const correction = shopExitTakenBackNote(exit, site);
  return { ...shown, note: shown.note ? `${shown.note} ${correction}` : correction };
}

/**
 * Why a counted, unsettled listing counts, in the newly-equipped log's order
 * (first read, then shop exit, then the listing alone), so a row and the page
 * it links to tell one story. With no stamp, the sentence follows the checks
 * the page lists: a Starlink read that has not settled is said as one, never
 * as "not confirmed".
 */
function listedNote(r: TailRecord, site: string): string {
  if (r.fleet?.first_read_counted_at) {
    return firstReadNote(r.fleet.first_read_counted_at, site, pageClock(r).dayOf);
  }
  if (r.shopExit) return shopExitNote(r.shopExit, site);
  const { starlink } = r.checks;
  const last = lastCheckClause(site);
  const since = r.listing?.listed_since ?? null;
  const listed = since === null ? "" : `${listedSentence(since || null)} `;
  if (starlink > 0) {
    const reads = starlink === 1 ? "One check" : `${fmt(starlink)} checks`;
    if (last) {
      return `${listed}${reads} of ours on ${site} read Starlink on it. Our checks had not settled on Starlink for this aircraft when they ended: ${last}.`;
    }
    return `${listed}${reads} of ours on ${site} read Starlink on it. Our checks of ${site} have not settled on Starlink for this aircraft yet.`;
  }
  const boundary = boundaryPhrase(r);
  if (boundary && r.checks.before?.total === r.checks.total) {
    return last
      ? `${listed}Our own checks did not confirm it: every one on record came before ${boundary.words}, and ${last}.`
      : `${listed}Our own check of ${site} has not confirmed it yet: every check of ours on record came before ${boundary.words}.`;
  }
  if (since !== null) return `${listingNote(since || null, site)}${readBefore(r, since, site)}`;
  if (last) return `Our own checks did not confirm it: ${last}.`;
  return `Our own check of ${site} has not confirmed it yet.`;
}

/** What the site showed before the sheet listed the plane: the listing counts
 * over that reading (database/listing-rule.ts), and the page says so. */
function readBefore(r: TailRecord, since: number, site: string): string {
  const { last } = r.checks;
  if (!last || last.checked_at >= since) return "";
  return ` Before that listing, on ${shortDate(last.checked_at)}, ${site} showed ${wifiPhrase(last.wifi_provider)}.`;
}

/** A listing our rule holds back (database/listing-rule.ts), in a sentence, and what it waits for. */
function heldAnswer(r: TailRecord): { answer: string; note: string } | null {
  const since = listedSentence(r.listing?.listed_since || null, r.tail);
  switch (r.reported?.reason) {
    case "new_listing":
      return {
        answer: since,
        note: "It is not in our count yet: a listing counts once it has stood for a full day.",
      };
    case "workbook_mark":
      return {
        answer: `${since} The community progress sheet has it ${r.pipeline ? pipelinePhrase(r.pipeline.state, null) : "in the shop or awaiting verification"}.`,
        note: "It is not in our count. It can count once the progress sheet no longer says so.",
      };
    case "many_at_once":
      return {
        answer: since,
        note: "It is not in our count yet: the sheet added many aircraft within a day, and we look at such a batch before we count it.",
      };
    default:
      return null;
  }
}

function caseAnswer(
  r: TailRecord,
  site: string,
  nowSec: number
): { answer: string; note: string | null } {
  const { tail } = r;
  const last = lastCheckClause(site);
  const fitting = fittingAnswer(r);
  if (fitting) {
    return {
      answer: `${tail} is ${fittingPhrase(fitting, utcToday(nowSec * 1000))}, per the community fleet sheet. Not in our count yet.${readingSentence(r, site)}`,
      note: `The date is the sheet's estimate. ${installNote("This page changes when that note goes, or our own check reads Starlink on the plane.", site)}`,
    };
  }
  const inPipeline = pipelineAnswer(r);
  if (inPipeline) {
    return {
      answer: `${inPipeline.lead(tail)} Not in our count yet.${readingSentence(r, site)}`,
      note: installNote(inPipeline.note, site),
    };
  }
  switch (r.kind) {
    case "verified":
      return {
        answer: `${tail} has Starlink.`,
        note: `Our own check of ${site} has read Starlink on this plane.`,
      };
    case "listed":
      return {
        answer: `${tail} probably has Starlink.`,
        note: `${listedNote(r, site)} It is in our count.`,
      };
    case "reported": {
      const reason = r.reported?.reason ?? "other_provider";
      const count = "It is not in our count.";
      const held = heldAnswer(r);
      if (held) return held;
      if (reason === "awaiting_check") {
        const unchecked = (r.reported?.checks_since_listed ?? 0) === 0;
        const before =
          unchecked && r.fleet?.verified_wifi
            ? ` Our last settled reading, ${wifiPhrase(r.fleet.verified_wifi)}, dates from before we saw the listing.`
            : settledRowNote(r, site);
        return {
          answer: unchecked
            ? `The community fleet sheet lists ${tail} with Starlink. We have not checked it on ${site} since we first saw the listing.`
            : `The community fleet sheet lists ${tail} with Starlink. Our reads of it on ${site} since the listing ${last ? "did not settle" : "have not settled"} on a reading.`,
          note: last
            ? `${count} We have not confirmed that it has Starlink, and ${last}.${before}`
            : `${count} We have not confirmed that it has Starlink; this page changes when our own check reads it.${before}`,
        };
      }
      return {
        answer: contradictedSentence(r, site),
        note:
          reason === "no_wifi"
            ? r.checks.starlink > 0
              ? `${count} ${someReadStarlink(r, last)}`
              : last
                ? `${count} Our checks never read Starlink on this plane.`
                : `${count} Our check has never read Starlink on this plane; this page changes when it does.`
            : last
              ? `${count} An airline's site can take several days to show a new install, so that reading may be out of date.`
              : `${count} An airline's site can take several days to show a new install; this page changes when our check agrees.`,
      };
    }
    case "observed":
      return {
        answer: `Our check of ${site} read Starlink on ${tail}, but no fleet list names the plane yet.`,
        note: "It is not in our count until a listing stands behind the reading.",
      };
    case "other":
      // Past the log's window /fleet still marks the cell, so the page still
      // names the listing. The answer stays "No" and the page out of search.
      if (r.sheetListing) {
        return {
          answer: contradictedSentence(r, site),
          note:
            r.checks.starlink > 0
              ? `It is not in our count. ${someReadStarlink(r, last)}`
              : last
                ? "It is not in our count: our checks did not agree with the listing."
                : "It is not in our count: our check has not agreed with the listing. This page changes if it does.",
        };
      }
      if (last) {
        return {
          answer: `${tail} did not have Starlink when we last checked: ${site} showed ${wifiPhrase(r.otherWifi)}.`,
          note: `${capitalize(last)}. A Starlink listing on the community fleet sheet since then would show here.`,
        };
      }
      return { answer: `${tail} does not have Starlink.${readingSentence(r, site)}`, note: null };
    default:
      if (r.checks.last) return uncheckedReadAnswer(r, r.checks.last, site);
      return {
        answer: `We have no Wi-Fi reading for ${tail}${last ? "" : " yet"}.`,
        note: `It is not on any Starlink list we read.${last ? ` ${capitalize(last)}.` : ""}`,
      };
  }
}

/** How our own fit-line listing found the plane (database/fit-line-listing.ts). */
const FIT_LINE_LISTED =
  "found by our flight data leaving the Starlink installation line the community fleet sheet's notes named";

function evidenceFacts(r: TailRecord, site: string, nowSec: number): TailFact[] {
  const facts: TailFact[] = [];
  const { listing, checks, fleet } = r;
  const { date, found } = pageClock(r);
  const equipped = r.kind === "verified" || r.kind === "listed";
  const marked = r.kind === "reported" || r.sheetListing !== null;
  if (listing && found && (equipped || marked)) {
    const by = listing.ownDiscovery
      ? "found by our own check"
      : listing.origin === "fit_line"
        ? FIT_LINE_LISTED
        : "from the community fleet sheet";
    facts.push({
      label: equipped ? "On our list since" : "Sheet listing first seen",
      value: `${foundPhrase(found)}, ${by}`,
    });
  } else if (r.sheetListing && r.kind !== "reported") {
    facts.push({ label: "Community fleet sheet", value: "Lists this plane with Starlink" });
  }
  // The settled reading is the consensus of several checks; the latest check
  // is one reading and can disagree with it, so each is shown under its name.
  const boundary = boundaryPhrase(r);
  const before = (sec: number) =>
    boundary && sec < boundary.at ? `, before ${boundary.words}` : "";
  if (fleet?.verified_at && fleet.verified_wifi) {
    // The roster's date moves only on discovery's own check: a settle the
    // hourly sweep or the sheet sync made on later reads keeps the old date,
    // while the listing's moves. Dated before the day only when both are.
    const settledAt = Math.max(fleet.verified_at, listing?.verified_at ?? 0);
    facts.push({
      label: "Settled reading",
      value: `${capitalize(readingLabel(fleet.verified_wifi))}, as of ${date(fleet.verified_at)}${before(settledAt)}`,
    });
  }
  if (checks.last) {
    facts.push({
      label: "Latest check",
      value: `${date(checks.last.checked_at)}: ${site} showed ${readingLabel(checks.last.wifi_provider)}${before(checks.last.checked_at)}`,
    });
    facts.push({ label: "Checks on record", value: checksOnRecord(checks, date, boundary?.words) });
  }
  if (r.fitting) {
    facts.push({
      label: "Install status",
      value: `${capitalize(fittingPhrase(r.fitting, utcToday(nowSec * 1000)))}, per the community fleet sheet's notes`,
    });
  } else if (r.pipeline) {
    const sheet = sheetRowDated(r.pipeline);
    facts.push({
      label: "Install status",
      value: `${capitalize(pipelinePhrase(r.pipeline.state, r.pipeline.mod_location))}, per the community progress sheet (${sheet.verb} ${sheet.date})`,
    });
  }
  if (r.firstFlight) {
    facts.push({
      label:
        r.kind === "listed" ? "First flight we saw since listing" : "First seen flying Starlink",
      value: `${firstFlightLabel(r.firstFlight)}, ${date(r.firstFlight.departed_at)}`,
    });
  }
  return facts;
}

/** "1 of 18 read Starlink, since Mar 27, 2026", with the checks split at the
 * day the jet began flying as it does now (boundaryPhrase). */
function checksOnRecord(
  checks: TailRecord["checks"],
  date: (sec: number) => string,
  boundaryWords: string | undefined
): string {
  const since = checks.since ? `, since ${date(checks.since)}` : "";
  const all = `${fmt(checks.starlink)} of ${fmt(checks.total)} read Starlink${since}`;
  const before = checks.before;
  if (!before || !boundaryWords) return all;
  if (before.total === checks.total) return `${all}, all before ${boundaryWords}`;
  const after = `${fmt(checks.starlink - before.starlink)} of ${fmt(checks.total - before.total)}`;
  return `${after} read Starlink since ${boundaryWords}; before it, ${fmt(before.starlink)} of ${fmt(before.total)}${since}`;
}

function datedSentence(r: TailRecord): string | null {
  const { date, found } = pageClock(r);
  const equipped = r.kind === "verified" || r.kind === "listed";
  const parts = [
    equipped && r.listing && found ? `on our list since ${foundPhrase(found)}` : null,
    r.checks.last ? `last checked ${date(r.checks.last.checked_at)}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `${capitalize(parts.join(", "))}.` : null;
}

function planeFacts(r: TailRecord, cfg: AirlineConfig, typeHref: string | null): TailFact[] {
  const facts: TailFact[] = [];
  const raw = r.fleet?.aircraft_type ?? r.listing?.aircraft ?? null;
  if (raw) {
    const name = aircraftName(raw);
    facts.push({
      label: "Type",
      value: name === raw ? name : `${name} (${raw})`,
      ...(typeHref ? { href: typeHref } : {}),
    });
  }
  const subfleet = r.fleet?.fleet ?? r.listing?.fleet ?? null;
  const operator = operatorLabel(r.fleet?.operated_by ?? r.listing?.operated_by ?? null, cfg.name);
  if (subfleet === "mainline") {
    facts.push({ label: "Operated by", value: `${cfg.name} (mainline)` });
  } else if (operator) {
    facts.push({ label: "Operated by", value: operator });
  } else if (subfleet === "express") {
    facts.push({ label: "Operated by", value: `${cfg.shortName} Express` });
  }
  if (r.fleet?.ship_number) facts.push({ label: "Ship number", value: r.fleet.ship_number });
  const faa = r.faa;
  if (faa) {
    if (faa.faa_model) facts.push({ label: "FAA model", value: faa.faa_model });
    if (faa.year_mfr) facts.push({ label: "Built", value: faa.year_mfr });
    if (faa.serial) facts.push({ label: "Serial number", value: faa.serial });
    if (faa.registrant) facts.push({ label: "Registered owner", value: faa.registrant });
    if (faa.mode_s_hex) facts.push({ label: "Mode S code", value: faa.mode_s_hex });
    if (faa.dereg_date) facts.push({ label: "Deregistered", value: faa.dereg_date });
  }
  return facts;
}

function flightRow(f: TailFlight, reader: ScopedReader, opts: TailPageOptions): TailFlightRow {
  const at = zonedDeparture(f.departure_time, airportTimezone(f.origin));
  const pair = tailFlightPair(f);
  return {
    flight_number: f.flight_number,
    flightHref: opts.flightLinks && f.linkable ? `/check-flight/${f.flight_number}` : null,
    origin: f.origin,
    destination: f.destination,
    route: f.destination ? `${f.origin} to ${f.destination}` : `from ${f.origin}`,
    routeHref:
      opts.routeLinks && pair && reader.routeHasData(pair.origin, pair.destination)
        ? routePlannerPath(pair.origin, pair.destination)
        : null,
    day: at.day,
    time: at.time,
    departure_time: f.departure_time,
  };
}

/**
 * An airline whose site shows which aircraft flies a flight and never its
 * Wi-Fi (Alaska): no check of ours reads Starlink there, so nothing on the
 * page may say one did, or that one will. The answer rests on what names the
 * plane instead: a rule the airline states for the whole type, a list, or the
 * airline's own chart for the type when it counts planes it doesn't name.
 */
interface SiteOnly {
  cfg: AirlineConfig;
  /** "alaskaair.com shows which aircraft flies a flight, not its Wi-Fi". */
  limit: string;
  site: string;
  typeName: string | null;
  /** Every plane of this type is counted by the airline's own rule. */
  byType: boolean;
  /** The chart's sentence for this plane's type, where it counts planes we can't name. */
  gap: string | null;
}

const LISTED_BY: Record<TailListingOrigin, string | null> = {
  sheet: "A fleet list named it with Starlink.",
  community: "A community list named it with Starlink.",
  discovery: null,
  type_rule: null,
  fit_line: null,
};

const LISTED_FROM: Record<TailListingOrigin, string> = {
  sheet: "from a fleet list",
  community: "from a community list",
  discovery: "found by our own check",
  type_rule: "by its type",
  fit_line: FIT_LINE_LISTED,
};

function siteOnlyVerdict(r: TailRecord, s: SiteOnly): { verdict: string; tone: Tone } {
  switch (r.kind) {
    case "verified":
    case "listed":
      return s.byType ? VERDICT.verified : { verdict: "Likely yes", tone: "success" };
    case "unchecked":
      return { verdict: s.gap ? "Can't tell yet" : "Not on our list", tone: "neutral" };
    default:
      return VERDICT[r.kind];
  }
}

function siteOnlyAnswer(
  r: TailRecord,
  s: SiteOnly,
  nowSec: number
): { answer: string; note: string | null } {
  const { tail } = r;
  const { cfg, typeName } = s;
  switch (r.kind) {
    case "verified":
    case "listed": {
      if (s.byType && typeName) {
        return {
          answer: `${tail} has Starlink.`,
          note: `${cfg.shortName} counts every ${cfg.shortName} ${typeName} as connected to Starlink, and ${tail} is one. It is in our count.`,
        };
      }
      const by = r.listing ? LISTED_BY[r.listing.origin] : null;
      return {
        answer: `${tail} is on our list of Starlink aircraft.`,
        note: `${by ? `${by} ` : ""}Our checks can't confirm it: ${s.limit}. It is in our count.`,
      };
    }
    case "observed":
      return {
        answer: `Our roster marks ${tail} with Starlink, but no list we read names the plane yet.`,
        note: "It is not in our count until a listing stands behind it.",
      };
    case "unchecked":
      return s.gap
        ? {
            answer: `We can't tell whether ${tail} has Starlink yet.`,
            note: `${s.gap} Our checks can't tell which: ${s.limit}.`,
          }
        : {
            answer: `${tail} is not on any Starlink list we read.`,
            note: `A check of ours can't add it: ${s.limit}.`,
          };
    default:
      return answerFor(r, s.site, nowSec);
  }
}

/** "How we know", without a reading: the check sees the plane, not its Wi-Fi. */
function siteOnlyEvidence(r: TailRecord, s: SiteOnly): TailFact[] {
  const facts: TailFact[] = [];
  const { listing, checks } = r;
  const equipped = r.kind === "verified" || r.kind === "listed";
  if (equipped && s.byType && s.typeName) {
    facts.push({
      label: "Why it counts",
      value: `${s.cfg.shortName} counts every ${s.typeName} it flies as connected`,
    });
  } else if (equipped && listing?.found) {
    facts.push({
      label: "On our list since",
      value: `${shortDate(listing.found)}${listing.foundApprox ? " or earlier" : ""}, ${LISTED_FROM[listing.origin]}`,
    });
  }
  if (checks.last) {
    facts.push({
      label: `Last seen on ${s.site}`,
      value: `${shortDate(checks.last.checked_at)}${checks.last.flight_number ? `, as the aircraft on ${checks.last.flight_number}` : ""}`,
    });
    facts.push({
      label: `Times ${s.site} named it on a flight`,
      value: `${fmt(checks.total)}${checks.since ? `, since ${shortDate(checks.since)}` : ""}`,
    });
  }
  if (r.firstFlight) {
    facts.push({
      label: "First seen flying Starlink",
      value: `${firstFlightLabel(r.firstFlight)}, ${shortDate(r.firstFlight.departed_at)}`,
    });
  }
  return facts;
}

function siteOnlyDated(r: TailRecord, s: SiteOnly): string | null {
  const equipped = r.kind === "verified" || r.kind === "listed";
  const parts = [
    equipped && !s.byType && r.listing?.found
      ? `on our list since ${shortDate(r.listing.found)}${r.listing.foundApprox ? " or earlier" : ""}`
      : null,
    r.checks.last ? `last seen on ${s.site} ${shortDate(r.checks.last.checked_at)}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `${capitalize(parts.join(", "))}.` : null;
}

/** The chart's sentence for one type: "Alaska counts 24 of its 79 737 MAX 9s
 * with Starlink (…). It doesn't say which aircraft, so we list none by tail
 * yet." Null where the chart names no more of the type than we do. */
function typeGap(cfg: AirlineConfig, reader: ScopedReader, raw: string | null): string | null {
  if (!raw) return null;
  const gaps = reader.getProgrammeHeadline()?.chartGaps;
  const family = normalizeAircraftType(raw);
  const types = gaps?.types.filter((t) => t.family === family) ?? [];
  return gaps && types.length > 0 ? typeGapSentences(cfg, { ...gaps, types }) : null;
}

export function buildTailPage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  tail: string,
  opts: TailPageOptions = {}
): TailPageModel | null {
  const nowSec = opts.nowSec ?? unixNow();
  const r = reader.getTailRecord(tail);
  if (!r) return null;
  const site = cfg.verifierBackend ? VERIFIER_SITE[cfg.verifierBackend] : `${cfg.shortName}'s site`;
  const equipped = r.kind === "verified" || r.kind === "listed";
  // Only an equipped tail is tracked; a stale row for one that left the list
  // would read as "this plane flies with Starlink".
  const upcoming = equipped ? reader.getTailUpcomingFlights(tail) : [];
  const recent = equipped ? reader.getTailRecentFlights(tail) : [];
  const departures = equipped
    ? reader.getTailDepartures(tail)
    : { days: 0, total: 0, airports: [] };
  const raw = r.fleet?.aircraft_type ?? r.listing?.aircraft ?? null;
  const typeHref = raw ? (opts.typeHrefFor?.(raw) ?? null) : null;
  const inPipeline = pipelineAnswer(r);
  const fitting = fittingAnswer(r);
  const siteOnly: SiteOnly | null = verifierReadsWifi(cfg)
    ? null
    : {
        cfg,
        limit: siteShowsAircraftNotWifi(cfg),
        site,
        typeName: raw ? aircraftName(raw) : null,
        byType: !!raw && cfg.typeDeterministicWifi?.(raw) === "confirmed",
        gap: r.kind === "unchecked" ? typeGap(cfg, reader, raw) : null,
      };
  return {
    tail,
    airline: cfg.shortName,
    kind: r.kind,
    indexable: r.indexable,
    ...tailWord(r, site),
    ...(siteOnly && !inPipeline && !fitting
      ? { ...siteOnlyVerdict(r, siteOnly), ...siteOnlyAnswer(r, siteOnly, nowSec) }
      : answerFor(r, site, nowSec)),
    installStatus: fitting
      ? "being fitted"
      : inPipeline && r.pipeline
        ? pipelinePhrase(r.pipeline.state, null)
        : null,
    typeName: raw ? aircraftName(raw) : null,
    typeHref,
    evidence: siteOnly ? siteOnlyEvidence(r, siteOnly) : evidenceFacts(r, site, nowSec),
    plane: planeFacts(r, cfg, typeHref),
    dated: siteOnly ? siteOnlyDated(r, siteOnly) : datedSentence(r),
    clockStation: siteOnly ? null : pageClock(r).station,
    faaRead: r.faa ? shortDate(r.faa.last_refreshed) : null,
    upcoming: upcoming
      .filter((f) => f.departure_time >= nowSec)
      .slice(0, TAIL_FLIGHT_ROWS)
      .map((f) => flightRow(f, reader, opts)),
    upcomingTotal: upcoming.length,
    recent: recent.slice(0, TAIL_FLIGHT_ROWS).map((f) => flightRow(f, reader, opts)),
    recentTotal: recent.length,
    recentDays: TAIL_RECENT_DAYS,
    departures: {
      ...departures,
      airports: departures.airports.slice(0, TAIL_AIRPORT_ROWS).map((a) => ({
        ...a,
        href: opts.airportHref?.(a.airport) ?? null,
      })),
    },
  };
}

/** "Does N12345 Have Starlink? United 737 MAX 9", with the install state
 * ahead of the plane for a tail in the pipeline ("Being installed, United…"). */
export function tailPageTitle(m: TailPageModel): string {
  const plane = m.typeName ? `${m.airline} ${m.typeName}` : `${m.airline} aircraft`;
  const status = m.installStatus ? `${capitalize(m.installStatus)}, ` : "";
  return `Does ${m.tail} Have Starlink? ${status}${plane}`;
}

/** The search snippet: the verdict, the answer, and the dates behind it. A
 * pipeline tail's answer opens on its install state, which is the verdict in
 * full, so the one-word form is left off to keep the reading inside the clamp. */
export function tailMetaDescription(m: TailPageModel): string {
  const plane = m.typeName ? ` ${m.tail} is ${article(m.airline)} ${m.airline} ${m.typeName}.` : "";
  const verdict = m.installStatus ? "" : `${m.verdict}. `;
  return `${verdict}${m.answer}${m.dated ? ` ${m.dated}` : ""}${plane}`;
}
