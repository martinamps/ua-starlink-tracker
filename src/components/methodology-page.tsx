import type React from "react";
import { AHEAD_SHARES, aheadFigures } from "../airlines/ahead-shares";
import { type SiteConfig, lastUpdatedOwner, siteAirline } from "../airlines/registry";
import { checksEndedOn } from "../airlines/united-checks";
import { OPENAPI_PATH } from "../api/openapi";
import { REPORTED_MAX_AGE_DAYS } from "../database/database";
import { listingsCheckedSentence } from "../database/listing-note";
import type { ListingHold } from "../database/listing-rule";
import { shopExitLinesPhrase } from "../database/shop-exit";
import { type TailEvidenceInput, isEquipped, tailEvidence } from "../database/sql/equipped";
import { ADSB_SWEEP_INTERVAL_MS } from "../scripts/adsb-sweep";
import { ALASKA_TRACKER_INTERVAL_MS } from "../scripts/alaska-tracker";
import { UNITED_DAILY_CHECK_BUDGET } from "../scripts/united-check-budget";
import { ONBOARD_CHECK_NOTICE } from "../server/passenger-report-fields";
import { SPEED_CHECK_NOTICE } from "../server/speed-check";
import {
  FLIGHT_SCORE_ANCHOR,
  type FlightScoreFigures,
  FlightScoreLine,
} from "./check-flight/flight-score";
import type { Link } from "./layout";
import { PageHeader, PageShell, Section, independenceSentence } from "./layout";
import { capitalize, longDate } from "./ui/format";

interface MethodologyPageProps {
  site: SiteConfig;
  /** When the job that owns lastUpdated last ran, never held back by another source. */
  stampedAt: string | null;
  /** When the airline's site last gave one of our checks a Wi-Fi reading. */
  siteAnsweredAt?: string | null;
  /** The site runs the automatic onboard check for Starlink connections. */
  onboardCheck?: boolean;
  /** United's stored flight score, quoted in its passage; absent when none may be. */
  flightScore?: FlightScoreFigures;
  pageLinks?: Link[];
  currentPath?: string;
}

export interface DataSource {
  name: string;
  cadence: string;
  detail: string;
  /** The interval of the job that reads the source, where the cadence is one
   * job's own. Absent on a source no job reads any more. */
  everyMs?: number;
  /** The credit a source's own terms ask for, shown under its detail. */
  credit?: React.ReactNode;
}

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent hover:underline"
    >
      {children}
    </a>
  );
}

const DAY_MS = 24 * 3600 * 1000;
/** A job's interval as the page's cadence; null for one the page has no word for. */
export function cadenceWords(everyMs: number): string | null {
  return everyMs === DAY_MS ? "daily" : null;
}

/** Said under /api/data where the daily fleet sync owns lastUpdated. */
export const FLEET_SYNC_STAMP_SENTENCE =
  "On this site that time moves once a day, with our daily pull of the fleet list, so a time up to a day old is normal.";

// Source lists mirror what actually runs per airline (registry verifierBackend
// + server.ts jobs) at the level the public README already describes — what we
// check and how often, not scraping mechanics. hasMethodology gates the route
// on membership here, so the feature flag and content can't drift apart. A
// source the counts don't read (the FAA registry) is not listed.
/** The cadence of a source nothing reads any more. */
export const NO_LONGER_READ = "no longer read";

const SOURCES: Record<string, DataSource[]> = {
  UA: [
    {
      name: "United.com",
      // The figures are the code's own: the ceiling is the budget's constant,
      // and tests/methodology-rate.test.ts holds "two to four days" to the
      // verifier's re-check window. "Scheduled": a run forced by hand is
      // counted against the ceiling but never refused by it.
      cadence: `at most ${UNITED_DAILY_CHECK_BUDGET} checks a day`,
      detail: `When United's site answers, we check an aircraft against the Wi-Fi it lists for the aircraft's upcoming flight. Our scheduled checks number at most ${UNITED_DAILY_CHECK_BUDGET} in any 24 hours, across the whole fleet. An aircraft on our Starlink list comes due for a fresh check two to four days after its last one, sooner when the spreadsheet and our check disagree, and it waits longer when the day's checks are used up or the site doesn't answer. Only this can mark an aircraft as verified.`,
    },
    {
      name: "Community fleet spreadsheet",
      cadence: "hourly",
      detail:
        "United fleet enthusiasts keep a per-aircraft equipment sheet. Its Starlink entries are reports until our own check confirms or contradicts them.",
    },
    {
      name: "Flightradar24 fleet and schedules",
      cadence: "fleet daily, schedules continuously",
      detail:
        "The fleet list gives us the total and each aircraft's type. Schedules tell us which aircraft flies which flight, and when a listed aircraft leaves a Starlink installation line on a ferry flight. When our check of United's site finds another aircraft on a flight, we show that aircraft on it until Flightradar24 next says otherwise.",
    },
    {
      // The sweep covers United only. Its sightings feed the shadow check of
      // schedule assignments, adsb_flight_draws (the predictor's history and
      // check-flight's change-of-aircraft caution) and recordAirborneSightings
      // (a negative tail's ground-gap recheck). No page, API or feed serves a
      // position, and the route outlook is gated off (outlook.ts).
      name: "ADS-B aircraft feeds",
      cadence: `every ${ADSB_SWEEP_INTERVAL_MS / 60_000} minutes`,
      detail:
        "We look up which flight number each United aircraft is broadcasting, and whether it is flying. We use this to learn which aircraft flew which flight: we compare it with the schedules' aircraft assignments, it adds to the flight history behind our predictions, and it shows whether a flight number usually changes aircraft on the way. When an aircraft without Starlink flies again after a long time on the ground, we may check it for a new install sooner. We never show the positions.",
      credit: (
        <>
          Data from <ExternalLink href="https://adsb.fi/">adsb.fi</ExternalLink>, with{" "}
          <ExternalLink href="https://adsb.lol/">adsb.lol</ExternalLink> as a backup when adsb.fi
          doesn't answer. adsb.lol's data is made available under the{" "}
          <ExternalLink href="https://opendatacommons.org/licenses/odbl/1-0/">
            Open Database License (ODbL) 1.0
          </ExternalLink>
          .
        </>
      ),
    },
  ],
  AS: [
    {
      // The job ticks every 90 seconds, but reads a plane only when it is due:
      // a week after its last read (ALASKA_VERIFY_THRESHOLD_HOURS), on its next flight.
      name: "Alaskaair.com",
      cadence: "each listed aircraft about once a week",
      detail:
        "We look up an aircraft's next flight to see whether that aircraft is the one flying it. The site shows the aircraft and its type, not its Wi-Fi, so whether it has Starlink comes from Alaska's own tracker and community reports.",
    },
    {
      name: "Flightradar24 fleet and schedules",
      cadence: "fleet daily, schedules continuously",
      detail:
        "The fleet list, regional E175s included, gives us our total and each aircraft's type. Schedules tell us which aircraft flies which flight.",
    },
    {
      name: "Alaska's own Starlink tracker",
      cadence: cadenceWords(ALASKA_TRACKER_INTERVAL_MS) ?? "",
      everyMs: ALASKA_TRACKER_INTERVAL_MS,
      detail:
        "Alaska's newsroom publishes how many aircraft of each type have Starlink. We read it for the count of each type.",
    },
    {
      // No job reads a forum list any more (CLAUDE.md: community tail lists
      // are no longer imported). The rows an earlier import stored still count
      // as reports, so the source stays on the page, said as it is.
      name: "Community install reports",
      cadence: NO_LONGER_READ,
      detail:
        "Frequent-flyer forums named mainline 737s with Starlink. We no longer read them. The aircraft we recorded from them stay as reports, never as verified.",
    },
  ],
};

/** What each United source says once our checks of united.com have stopped
 * (united-checks.ts), laid over its entry above. */
function unitedSourcesAfter(ended: string): Record<string, Partial<DataSource>> {
  return {
    "United.com": {
      cadence: `last checked ${ended}`,
      detail: `Until ${ended} we checked aircraft against the Wi-Fi United lists for their upcoming flights. We no longer do. What those checks found still stands, and no aircraft has been newly verified since.`,
    },
    "Community fleet spreadsheet": {
      detail: `United fleet enthusiasts keep a per-aircraft equipment sheet. Its Starlink entries are reports. Our own checks confirmed or contradicted them until ${ended}.`,
    },
    "Flightradar24 fleet and schedules": {
      detail:
        "The fleet list gives us the total and each aircraft's type. Schedules tell us which aircraft flies which flight, and when a listed aircraft leaves a Starlink installation line on a ferry flight.",
    },
    "ADS-B aircraft feeds": {
      detail:
        "We look up which flight number each United aircraft is broadcasting, and whether it is flying. We use this to learn which aircraft flew which flight: we compare it with the schedules' aircraft assignments, it adds to the flight history behind our predictions, and it shows whether a flight number usually changes aircraft on the way. We never show the positions.",
    },
  };
}

/** Every airline's sources, for the test that holds each cadence to its job. */
export function methodologySources(code: string): readonly DataSource[] {
  const sources = SOURCES[code] ?? [];
  const ended = code === "UA" ? checksEndedOn("united.com") : null;
  if (!ended) return sources;
  const after = unitedSourcesAfter(ended);
  return sources.map((s) => ({ ...s, ...after[s.name] }));
}

/**
 * The cases of a reported aircraft, each as the input the one definition of
 * "equipped" takes (sql/equipped.ts). The page never states which of them
 * count: it asks tailEvidence and isEquipped at render, so a change to the
 * counting rule changes the sentence with it. `until` is what ends a case
 * that is out of the count, and `shown` is where a reader meets it meanwhile.
 */
export interface ReportedCase {
  when: string;
  /** The same case as the README says it, after "when ". */
  readme: string;
  evidence: TailEvidenceInput;
  until: string;
  shown: string;
  /** For a counted case that ends by itself: what ends it, after the count's words. */
  ends?: string;
  /** The listing rule's hold that makes the case (database/listing-rule.ts). */
  hold?: ListingHold;
  /** Holds only while united.com is being checked, so no README sentence. */
  whileChecked?: true;
  /** `until` and `ends` while our checks of united.com are stopped, where they name a check. */
  stopped?: Partial<Pick<ReportedCase, "until" | "ends">>;
}

/** Nothing but a check of ours clears these cases, and none runs. */
const UNTIL_CHECKED_AGAIN = { until: "we can check it again" };

const UNREAD_LISTING = { verified_wifi: null };
const HELD = { listed: UNREAD_LISTING, fleet: { starlink_status: "unknown" }, inMod: true };
const NOT_CONFIRMED = 'The newly equipped page lists it as "Not confirmed".';

export const UA_REPORTED_CASES: readonly ReportedCase[] = [
  {
    // database/listing-rule.ts: a full day on the sheet, whatever united.com
    // read before the listing.
    when: "The spreadsheet has listed it for at least a day, and nothing below speaks against it",
    readme: "the sheet has listed it for at least a day and nothing named next speaks against it",
    evidence: { listed: UNREAD_LISTING, fleet: { starlink_status: "unknown" } },
    until: "our checks read Starlink on it",
    shown: NOT_CONFIRMED,
    ends: "for as long as the spreadsheet lists it",
  },
  {
    when: "The spreadsheet has listed it for less than a day",
    readme: "the sheet has listed it for less than a day",
    evidence: HELD,
    hold: "new",
    until: "the day has passed",
    shown: NOT_CONFIRMED,
  },
  {
    when: "Our check, made after the spreadsheet listed it, read another Wi-Fi system, or none",
    readme:
      "a check of the tracker's own, made after the listing, read another Wi-Fi system or none",
    evidence: { listed: UNREAD_LISTING, fleet: { starlink_status: "negative" } },
    until: "our checks read Starlink on it",
    stopped: UNTIL_CHECKED_AGAIN,
    shown: `Its own page, its flights and the newly equipped page say "Not confirmed". They say "No" once a check made more than ${REPORTED_MAX_AGE_DAYS} days after we first saw the listing still doesn't read Starlink. Time alone never turns it into "No".`,
  },
  {
    when: "The spreadsheet's own note says the aircraft is still being fitted",
    readme: "the sheet's own note says the aircraft is still being fitted",
    evidence: HELD,
    until: "the note lapses or our checks read Starlink on it",
    stopped: { until: "the note lapses" },
    shown: "Its own page says where it is being fitted.",
  },
  {
    when: "The community's progress sheet has it in the shop, or waiting to be verified",
    readme: "the community's progress sheet has it in the shop or waiting to be verified",
    evidence: HELD,
    hold: "workbook",
    until: "that mark is gone or our checks read Starlink on it",
    stopped: { until: "that mark is gone" },
    shown: NOT_CONFIRMED,
  },
  {
    when: "The spreadsheet listed unusually many aircraft within a day",
    readme: "the sheet listed unusually many aircraft within a day",
    evidence: HELD,
    hold: "many_at_once",
    until: "we have looked at the change",
    shown: NOT_CONFIRMED,
  },
  {
    // sql/equipped.ts, evidence 7: it outranks a settled reading of another
    // system, so the case carries one, and the five days are its own end.
    when: `Our own flight data shows it leaving a Starlink installation line on a ferry flight, from a line where every such departure we measured before this rule began turned out to have Starlink (${shopExitLinesPhrase()}), within three days of the listing, or while the spreadsheet's own note has it being fitted at that line (only on these: ${shopExitLinesPhrase({ fitNote: true })})`,
    readme: "",
    evidence: {
      listed: { verified_wifi: "Thales" },
      fleet: { starlink_status: "negative" },
      shopExit: true,
    },
    until: "our checks read Starlink on it",
    shown: NOT_CONFIRMED,
    ends: "for five days from that flight, even while our checks still read another Wi-Fi system. After those five days it stays only where one of the other cases here counts it. If it comes out then, and our checks had not read Starlink on it at all, its pages say the count was taken back. A ferry that a later lookup, made before it was due, no longer lists ends the count at once",
    whileChecked: true,
  },
];

/** The cases the count goes by now: an early count on a ferry waits for a
 * check of ours, so it ends with them (shopExitTiedSql). */
export function reportedCasesNow(): readonly ReportedCase[] {
  return checksEndedOn("united.com")
    ? UA_REPORTED_CASES.filter((c) => !c.whileChecked)
    : UA_REPORTED_CASES;
}

/** How a listing leaves the count (settleDrops), and what holds a big change. */
export const UA_DROPS_SENTENCE =
  "When the spreadsheet stops listing an aircraft, it comes out of our count, unless our latest checks read Starlink on it. If unusually many aircraft leave the spreadsheet within a day, we look at the change before we take any of them out.";

/** The words the tail pages and the newly-equipped page use for each side. */
export function reportedCaseSentence(reported: ReportedCase): string {
  const c = checksEndedOn("united.com") ? { ...reported, ...reported.stopped } : reported;
  return isEquipped(tailEvidence(c.evidence))
    ? `${c.when}: it is in our count, shown as "Probably"${c.ends ? `, ${c.ends}` : ""}.`
    : `${c.when}: it is not in our count until ${c.until}. ${c.shown}`;
}

/**
 * The README's two sentences on a reported aircraft, from the same cases and
 * the same rule as the page's, so the two can't part: the README has to carry
 * this text, and a change to the counting rule changes it.
 */
export function reportedCasesReadme(cases: readonly ReportedCase[] = UA_REPORTED_CASES): string {
  const side = (counted: boolean) =>
    cases
      .filter((c) => !c.whileChecked)
      .filter((c) => isEquipped(tailEvidence(c.evidence)) === counted)
      .map((c) => `when ${c.readme}`)
      .join(", or ");
  return `A reported aircraft is in the count, as "probably", ${side(true)}. It is not in the count ${side(false)}.`;
}

/**
 * United's sentence on our own fit-line listing (database/fit-line-listing.ts):
 * the sheet's fit note and our ferry sighting count a jet the sheet does not
 * list yet, through the shop-exit count alone (sql/equipped.ts, evidence 7).
 */
export const UA_FIT_LINE_SENTENCE = `An aircraft the spreadsheet does not list yet is in our count too, shown as "Probably", when the spreadsheet's own note has it being fitted with Starlink at one of these lines (${shopExitLinesPhrase({ fitNote: true })}) and our own flight data shows it leaving that same line on a ferry flight. It stays in for five days from that flight at most: once the spreadsheet lists it, the cases above apply, and once our checks settle on Starlink for it, it is verified. It comes out at once if the spreadsheet drops its note or our checks read another Wi-Fi system on it.`;

/**
 * United's "Verified" sentence. "Settled" is the tier rule's word
 * (equippedTier): a read that has not settled leaves the tail "listed", so the
 * page may not say one sighting verifies. tests/verified-words.test.ts runs
 * the settling rule on one read, on two, and on two after other reads, and
 * holds these words to what it returns.
 */
export const UA_VERIFIED_SENTENCE =
  "Our checks of united.com have settled on Starlink for it. One Starlink read is not enough: it takes at least two, and more where earlier checks read another Wi-Fi system. Our checks also cover aircraft the spreadsheet does not list, so an aircraft can be verified and counted before the spreadsheet lists it.";

/**
 * United's reconcile sentence. What takes a listed aircraft out is a settled
 * reading (sql/equipped.ts, evidence 1 and 2), never a read that has not
 * settled. The exception is holdEstablishedStarlink's (database.ts), with its
 * own numbers. Both held by the same test.
 */
export const UA_RECONCILE_SENTENCE =
  "Once an hour we reconcile the sources. A settled reading of ours wins: once our checks settle on another Wi-Fi system for an aircraft, or on none, it comes out of the total. A later listing in the spreadsheet can bring it back, as above. Apart from the ferry flights above, there is one exception, because united.com has at times named another system on aircraft it had listed with Starlink for weeks. An aircraft that has read Starlink at least three times, over three days or more, stays in while the spreadsheet lists it, even if later checks read another system or none. Without that listing it comes out after at least ten reads of another system, the newest of them 30 days or more after its last Starlink read.";

/** United's three sentences above, once our checks of united.com have stopped. */
function unitedChecksAfter(ended: string) {
  return {
    verified: `Our checks of united.com settled on Starlink for it, on or before ${ended}. One Starlink read was not enough: it took at least two, and more where earlier checks read another Wi-Fi system. Our checks also covered aircraft the spreadsheet did not list.`,
    fitLine: undefined,
    reconcile:
      "Once an hour we reconcile the sources. A settled reading of ours still wins: an aircraft our checks settled on another Wi-Fi system, or on none, stays out of the total, unless the spreadsheet has listed it since, as above. There is one exception, because united.com has at times named another system on aircraft it had listed with Starlink for weeks. An aircraft that read Starlink at least three times, over three days or more, stays in while the spreadsheet lists it, even where later checks read another system or none.",
  };
}

/** What "verified" means and how the sources settle, per airline: United's
 * site shows each aircraft's Wi-Fi, Alaska's shows only its type. */
const CHECKS: Record<
  string,
  {
    verified: string;
    reported: string;
    reportedCases?: readonly ReportedCase[];
    fitLine?: string;
    reconcile: string;
  }
> = {
  UA: {
    verified: UA_VERIFIED_SENTENCE,
    reported:
      "The community spreadsheet lists it with Starlink, and our own check has not confirmed it. Whether it counts depends on what else we know:",
    reportedCases: UA_REPORTED_CASES,
    fitLine: UA_FIT_LINE_SENTENCE,
    reconcile: UA_RECONCILE_SENTENCE,
  },
  AS: {
    verified:
      "Alaskaair.com showed the aircraft on a flight, and it's an E175, a type where every aircraft has Starlink.",
    reported:
      "It's an E175 that alaskaair.com has not shown us on a flight yet, or a community source says it has Starlink. It counts toward the total.",
    // The hourly job only applies the type rule here: no reading of Wi-Fi
    // exists to settle one source against another. The rule stops at the
    // tracker's own count (typeRuleCounts).
    reconcile:
      "An E175 counts by its type, because Alaska's own tracker counts every E175 as connected. If our fleet list has more of them than that tracker, the new ones wait until it counts them too.",
  },
};

/**
 * What United's flight score compares, in the words of the five-day report.
 * The flight pages' accuracy line links here (#flight-score), so a reader
 * learns what "expected" and "United showed" mean and what the score leaves out.
 */
export const UA_FLIGHT_SCORE_PASSAGE = [
  `"Expected" is our last reading, on United's site, of the plane listed for the flight, not the answer or the odds a page gave.`,
  "Each flight scored was checked in the last day or two before it left, so a plane swapped in after that isn't seen.",
  "The flights scored are the ones our checker picked, to re-check planes we know and to find new ones: not every United flight.",
  "Both readings are United's site, not what passengers got on board.",
].join(" ");

/** What stands behind a flight page's "75% left with it": which days, how it
 * was counted, and which figure is an estimate. Each side goes with its figure
 * once that is too old to quote; none left, no passage. */
export function aheadPassage(nowSec: number): string[] {
  const { yes, no, turning, maxAgeDays } = aheadFigures(nowSec);
  const types = `${turning.slice(0, -1).join(", ")} and ${turning[turning.length - 1]}`;
  const said = [
    yes &&
      `For a flight planned on a plane with Starlink 12 hours or more ahead, the page says how many such flights, on that type of plane, left with Starlink. We measured this from ${yes}: once a day we noted the planes on the schedule, and public ADS-B data then showed which plane left. A flight counts if that plane was on our Starlink list, even if it wasn't the one planned.`,
    no &&
      `For a flight planned on a plane without Starlink, of a type United is still fitting (${types}), the page says how many leave with Starlink after all. This is an estimate: the middle one of three counts from the schedule and the flights of ${no}.`,
  ].filter((s): s is string => !!s);
  return said.length > 0
    ? [...said, `We quote these figures for ${maxAgeDays} days after the last day they cover.`]
    : [];
}

/** True when SOURCES documents this airline — the /methodology handler 404s
 * otherwise, so a feature gate flipped on without content can't silently
 * render an empty-source page. */
export function hasMethodology(code: string): boolean {
  return code in SOURCES;
}

function Prose({ children }: { children: React.ReactNode }) {
  return <div className="space-y-3 text-sm leading-relaxed text-secondary">{children}</div>;
}

export default function MethodologyPage({
  site,
  stampedAt,
  siteAnsweredAt,
  onboardCheck = false,
  flightScore,
  pageLinks,
  currentPath,
}: MethodologyPageProps) {
  const cfg = siteAirline(site);
  const sources = methodologySources(cfg.code);
  const ended = checksEndedOn(cfg.verifySite);
  const checks = ended ? { ...CHECKS[cfg.code], ...unitedChecksAfter(ended) } : CHECKS[cfg.code];
  const dateLabel = longDate(stampedAt);
  const siteAnswered = longDate(siteAnsweredAt);
  const allRead = !ended && sources.every((s) => s.cadence !== NO_LONGER_READ);
  // What stampedAt dates: the job that stamps it, never the newest check.
  const stamped =
    lastUpdatedOwner(cfg.code) === "sheet-scrape"
      ? "We last read the community spreadsheet on"
      : "We last pulled the fleet list on";
  const listingsRight = listingsCheckedSentence(Math.floor(Date.now() / 1000));
  const ahead = aheadPassage(Math.floor(Date.now() / 1000));
  const partners = cfg.programmePartners?.partners.map((p) => p.label).join(" and ");

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader title={`How we verify ${cfg.shortName} Starlink data`} />

      <Section
        title="Where the data comes from"
        dek={
          allRead
            ? `We cross-check ${sources.length} sources:`
            : "Our data comes from these sources:"
        }
      >
        <ul className="space-y-4 text-sm leading-relaxed">
          {sources.map((s) => (
            <li key={s.name}>
              <div className="text-primary">
                <span className="font-semibold">{s.name}</span>
                <span className="text-muted"> · {s.cadence}</span>
              </div>
              <p className="mt-1 text-secondary">{s.detail}</p>
              {s.credit && <p className="mt-1 text-muted">{s.credit}</p>}
            </li>
          ))}
        </ul>
      </Section>

      <Section title="How an aircraft counts as having Starlink">
        <Prose>
          <p>An aircraft is verified or reported:</p>
          <ul className="list-disc space-y-2 pl-5">
            <li>
              <span className="font-semibold text-primary">Verified.</span> {checks?.verified}
            </li>
            <li>
              <span className="font-semibold text-primary">Reported.</span> {checks?.reported}
              {checks?.reportedCases && (
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  {reportedCasesNow().map((c) => (
                    <li key={c.when}>{reportedCaseSentence(c)}</li>
                  ))}
                </ul>
              )}
            </li>
          </ul>
          {checks?.reportedCases && (
            <p>
              {UA_DROPS_SENTENCE}
              {listingsRight && ` ${listingsRight}`}
            </p>
          )}
          {checks?.fitLine && <p>{checks.fitLine}</p>}
          <p>
            A flight more than about 2 days out has no aircraft yet, so its answer is a probability
            {cfg.flightHistoryModel
              ? cfg.code === "UA"
                ? " from the aircraft it has used before and, for a mainline flight, how often the planes it could be swapped to have Starlink, adding for a date more than a day ahead the planes of those types likely to get Starlink by then, counted up to 21 days ahead, at each type's pace over the last 30 days, and leaning more on the planes it could be swapped to for a date over a week ahead"
                : " from the aircraft it has used before"
              : " from the types of aircraft that fly it and the share of each type with Starlink"}
            . Predictions never change the fleet count.
          </p>
          <p>{checks?.reconcile}</p>
        </Prose>
      </Section>

      {cfg.code === "UA" && !ended && (
        <Section title="How we score our flight answers" id={FLIGHT_SCORE_ANCHOR}>
          <Prose>
            {flightScore && (
              <FlightScoreLine figures={flightScore} withLink={false} className="text-primary" />
            )}
            <p>{UA_FLIGHT_SCORE_PASSAGE}</p>
          </Prose>
        </Section>
      )}

      {cfg.code === AHEAD_SHARES.airline && ahead.length > 0 && (
        <Section title="How often a planned plane changes" id="planned-planes">
          <Prose>
            {ahead.map((said) => (
              <p key={said}>{said}</p>
            ))}
          </Prose>
        </Section>
      )}

      <Section title="How fresh it is">
        <Prose>
          <p>
            Schedule updates run all day, and most pages show a change within a minute or two.
            Flight odds, route plans and some aircraft look-ups can be up to an hour old.
            {!ended &&
              siteAnswered &&
              ` ${capitalize(cfg.verifySite)} last answered one of our checks on ${siteAnswered}.`}
            {dateLabel && (
              <>
                {" "}
                {stamped} {dateLabel}.
              </>
            )}
          </p>
          {ended && (
            <p>
              Our last check of united.com was on {ended}. You can still rely on what we verified by
              then: United's own site showed Starlink on each of those aircraft in at least two
              checks. Changes since then come from the community spreadsheet and our flight data,
              and we have not confirmed them ourselves.
            </p>
          )}
        </Prose>
      </Section>

      <Section title="What we can't tell you">
        <Prose>
          <ul className="list-disc space-y-2 pl-5">
            <li>
              The aircraft can change up to departure, so yours may not be the one we checked.
            </li>
            <li>We track aircraft, not connection quality or outages on a given flight.</li>
            <li>
              Where we give an install date, it is the day the aircraft joined our list, which can
              be well after the work was done.
            </li>
          </ul>
        </Prose>
      </Section>

      {onboardCheck && (
        <Section title="What this site checks from your browser" id="onboard-check">
          <Prose>
            <p>{ONBOARD_CHECK_NOTICE.when}</p>
            <p>{ONBOARD_CHECK_NOTICE.what}</p>
            <p>
              {ONBOARD_CHECK_NOTICE.kept} {ONBOARD_CHECK_NOTICE.use}
            </p>
            <p>{ONBOARD_CHECK_NOTICE.banner}</p>
            <p>{SPEED_CHECK_NOTICE.what}</p>
            <p>
              {SPEED_CHECK_NOTICE.kept} {SPEED_CHECK_NOTICE.shown}
            </p>
          </Prose>
        </Section>
      )}

      {/* The Dataset JSON-LD on this page declares /api/data as its
          distribution; Google requires the markup to describe content that is
          actually on the page, so the download has to be visible here too. */}
      <Section title="Get the data">
        <Prose>
          <p>
            <a href="/api/data" className="font-mono text-accent hover:underline">
              /api/data
            </a>{" "}
            is open JSON, no key needed. It lists the Starlink {cfg.shortName} aircraft we count
            (type, operator
            {cfg.verifierBackend === "united"
              ? ", date found, and the Wi-Fi the community sheet lists"
              : " and, where we have one, the date found"}
            ),{" "}
            {partners
              ? `fleet totals without the ${partners} aircraft our headline adds`
              : "the fleet totals behind the headline percentage"}
            , the last-updated time, and upcoming flights for each of those aircraft. Read{" "}
            <code className="font-mono">countedAt</code>, the date of the counts, with them.
            {/* Only the daily fleet sync stamps a fleet-meta airline's time, so
                it nears a day old before the next sync while the checks behind
                the count keep running; unsaid, readers and assistants comparing
                sites take it for stale data. */}
            {lastUpdatedOwner(cfg.code) === "fleet-meta" && ` ${FLEET_SYNC_STAMP_SENTENCE}`}
          </p>
          <p>
            The same aircraft with the date each was found{partners && ", where we have one"}, as a
            spreadsheet:{" "}
            <a href="/data/starlink-tails.csv" className="font-mono text-accent hover:underline">
              /data/starlink-tails.csv
            </a>
            .
            {cfg.verifierBackend === "united" &&
              " Its dates are UTC days, and each is the found date the newly equipped log and the plane's own page give. Their other dates for a plane that left a Starlink fit line, such as the ferry out and the day we counted it, are that line's local days."}
          </p>
          <p>
            The JSON API's main endpoints, with their parameters and answers, are described in
            OpenAPI 3.1 at{" "}
            <a href={OPENAPI_PATH} className="font-mono text-accent hover:underline">
              {OPENAPI_PATH}
            </a>
            .
          </p>
        </Prose>
      </Section>

      <Section title="Citing this data" id="cite">
        <Prose>
          <p>
            Quote the count on the{" "}
            <a href="/" className="text-accent hover:underline">
              homepage
            </a>{" "}
            (element id <code className="font-mono">starlink-stat</code>), which gives{" "}
            {partners
              ? `${cfg.shortName}'s own count and ours, each with its fleet total`
              : `the ${cfg.name} count, the fleet total and the percentage`}
            . The numbers change, so include the date from the page's "Data last updated" line.
            Credit to {site.canonicalHost} is appreciated. The{" "}
            <a
              href="https://github.com/martinamps/ua-starlink-tracker"
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:underline"
            >
              source code
            </a>{" "}
            is public.
          </p>
          {/* The site bar's line is marked out of search snippets; this is the
              one place a page says it in its own text. */}
          <p>{independenceSentence(site)}</p>
        </Prose>
      </Section>
    </PageShell>
  );
}
