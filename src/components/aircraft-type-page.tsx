import { Fragment } from "react";
import {
  type AircraftAnswer,
  type AircraftPageDef,
  type OfficialCount,
  PROVIDER_NAMES,
  SHARE_KINDS,
  type TypeFaqItem,
  factText,
  fleetTargetNotes,
  sheetComparison,
  targetFact,
  tenantCopy,
  typeTargetFact,
} from "../airlines/aircraft-pages";
import {
  type AnnouncedSubfleet,
  announcedSubfleets,
  serviceFromSec,
} from "../airlines/announced-subfleets";
import { passedGoalSuffix } from "../airlines/fact-goal";
import {
  type ProgrammeExclusionCaveat,
  type SiteConfig,
  programmeExclusionCaveat,
  siteAirline,
} from "../airlines/registry";
import { type RolloutFact, formatFactDate } from "../airlines/rollout-facts";
import { conversionFrom, reportedWords } from "../airlines/type-conversions";
import { isStarlinkProvider } from "../database/sql/equipped";
import { MIN_INSTALLS_FOR_PACE } from "../outlook/pace";
import { type SpeedFigure, speedMethodHref } from "../server/speed-check";
import type { AircraftTypePageData, AircraftVerdictKind, FleetTail, WifiProvider } from "../types";
import { type AircraftSpec, firstFlight, rangeMiles } from "../utils/aircraft-specs";
import { article } from "../utils/grammar";
import { Faq } from "./faq";
import { FleetAnswerNote, hasFleetAnswerNote } from "./fleet/answer-note";
import { TailGrid, TypeTailList } from "./fleet/hangar";
import {
  MovementsPanel,
  PipelineBar,
  PipelineTailChip,
  sheetTypeName,
  stationKey,
} from "./fleet/pipeline";
import { ProviderLegend, legendLabels, providerLabels, tailLabel } from "./fleet/providers";
import { type AirlineTypeCount, ShareBarRow, providerCounts } from "./fleet/type-bars";
import { FlightSearchForm } from "./flight-search-form";
import type { Link } from "./layout";
import {
  EYEBROW,
  H2,
  LINK,
  PANEL,
  PageHeader,
  PageShell,
  SkipLink,
  SkipTarget,
  StatInline,
} from "./layout";
import {
  type TypeOutlookRef,
  forecastSentence,
  foundSentence,
  paceBlocks,
  targetSentence,
} from "./outlook-copy";
import { quietListSentence } from "./quiet-list";
import { SpeedFigureLine } from "./speed-figure";
import { tailHref } from "./tail-link";
import { capitalize, fmt, shortDate } from "./ui/format";

interface AircraftTypeSibling {
  slug: string;
  short: string;
  /** The figure the sibling's own page leads with. */
  starlink: number;
  total: number;
  outsideProgramme?: { label: string };
  /** Set where that figure is the airline's own count. */
  per?: AirlineTypeCount | null;
}

interface AircraftTypePageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
  def: AircraftPageDef;
  data: AircraftTypePageData;
  answer: AircraftAnswer;
  facts: RolloutFact[];
  faq: TypeFaqItem[];
  siblings: AircraftTypeSibling[];
  lastUpdated: string | null;
  checkFlight: boolean;
  spec: AircraftSpec | null;
  /** Install pace and the next two months; absent where there's nothing
   * backtested to say (a complete type, an airline without dated installs). */
  outlook?: TypeOutlookRef | null;
  /** One sentence for each fleet-wide target whose day is over. */
  targetNotes?: readonly string[];
  /** Passengers' onboard speed checks on this type, once past their gate. */
  speed?: SpeedFigure | null;
}

const VERDICT_CLASS: Record<AircraftVerdictKind, string> = {
  all: "verdict verdict-yes",
  all_checked: "verdict verdict-yes",
  most: "verdict verdict-most",
  some: "verdict verdict-some",
  verifying: "verdict verdict-wait",
  installing: "verdict verdict-no",
  none: "verdict verdict-no",
  official_none: "verdict verdict-no",
  not_in_programme: "verdict verdict-no",
  unknown: "verdict verdict-wait",
};

const TARGET_IN_HEADER: ReadonlySet<AircraftVerdictKind> = new Set([
  "verifying",
  "installing",
  "none",
]);

const H2_CARD = `${H2} mb-3`;
const CARD = `${PANEL} mb-4`;

/** Every tail of the type as one square, colored by its Wi-Fi today. */
function TailMatrix({
  def,
  data,
  airline,
  official,
}: {
  def: AircraftPageDef;
  data: AircraftTypePageData;
  airline: string;
  official: OfficialCount | null;
}) {
  const copy = tenantCopy(data.airline);
  // Where the airline publishes nothing per tail, an unlit square is "no
  // data", never "not checked yet": nobody is going to check it.
  const labels = providerLabels(copy.checksEveryTail ? "tail" : "type");
  const counts = providerCounts(data.tails);
  const listed = counts.starlink_listed;
  return (
    <div
      className="mt-5 border-t border-subtle pt-4"
      data-equipped={data.equipped}
      data-total={data.total}
      data-official={official ? official.count : undefined}
    >
      <div className={EYEBROW}>
        Wi-Fi on {airline} {def.short}s
      </div>{" "}
      <TailGrid tails={data.tails} size="lg" labels={labels} />
      <ProviderLegend counts={counts} labels={legendLabels(data.tails, labels)} className="mt-3" />
      <p className="text-xs text-muted mt-2">
        {copy.checksEveryTail
          ? "One square per aircraft, as last checked on united.com."
          : official && official.count > data.equipped
            ? // The figure and its date stand on the line above; this is why
              // fewer squares are lit than the airline counts.
              `${airline} doesn't say which aircraft it counts, so we list ${data.equipped === 0 ? "none" : `only ${fmt(data.equipped)}`} by tail${data.equipped === 0 ? " yet" : ""}.`
            : listed > 0
              ? // A listed square is unsettled: lit by the airline's own word
                // for the whole type, or from a report naming the tail.
                // Nothing we read confirms either, so "confirmed" overstates.
                official?.all
                ? `${airline} counts every ${def.short} as connected, so the ${fmt(listed)} listed ${listed === 1 ? "tail is" : "tails are"} lit by aircraft type, not checked one by one.`
                : `${airline} doesn't publish Wi-Fi per aircraft, so the ${fmt(listed)} listed ${listed === 1 ? "tail is" : "tails are"} on our list from reports, not confirmed.`
              : official?.all
                ? `${airline} counts every ${def.short} as connected, so the tails are lit by aircraft type, not checked one by one.`
                : `${airline} doesn't publish Wi-Fi per aircraft, so only tails we can name are lit.`}
      </p>
    </div>
  );
}

const FLIGHT_CARD_ID = "check-your-flight";

function Header({
  site,
  def,
  data,
  answer,
  airline,
  lastUpdated,
  target,
  targetNotes,
  flightCardId,
}: {
  site: SiteConfig;
  def: AircraftPageDef;
  data: AircraftTypePageData;
  answer: AircraftAnswer;
  airline: string;
  lastUpdated: string | null;
  target: RolloutFact | null;
  targetNotes?: readonly string[];
  flightCardId: string | null;
}) {
  const official: OfficialCount | null = answer.official;
  return (
    <section className={`${CARD} ${VERDICT_CLASS[answer.kind]}`}>
      <p id="answer" className="text-base text-secondary leading-relaxed text-pretty">
        <strong className="font-display text-lg text-primary">{answer.headline}</strong>{" "}
        {answer.sentence}
        {lastUpdated && <span className="text-muted text-sm"> As of {lastUpdated}.</span>}
      </p>
      <FleetAnswerNote
        site={site}
        idPrefix="type"
        // The FAQ's rule for its own "is it free" row: only a type with
        // Starlink aircraft to be free on.
        free={SHARE_KINDS.has(answer.kind)}
        formId={flightCardId}
        className="mt-2 max-sm:items-start"
      />{" "}
      {official && (
        <p className="text-sm text-muted mt-3">
          {airline}'s own count: <StatInline n={official.count} />, from{" "}
          <a href={official.url} className={LINK} rel="noopener noreferrer" target="_blank">
            {official.sourceLabel}
          </a>
          {`, updated ${formatFactDate(official.asOf)}.`}
        </p>
      )}{" "}
      <RebuildNote def={def} data={data} airline={airline} />{" "}
      {target?.asOf && (
        <p className="text-sm text-muted mt-3">
          {airline}'s stated target ({formatFactDate(target.asOf)}): {factText(target)}
          {passedGoalSuffix(target, Date.now(), fleetTargetNotes(target, def.slug, targetNotes))}
          {fleetTargetNotes(target, def.slug, targetNotes)}
          {def.retiring && ` ${def.retiring}`}
        </p>
      )}{" "}
      <TailMatrix def={def} data={data} airline={airline} official={official} />
    </section>
  );
}

/** On a type the airline is rebuilding as a Starlink type: the "no" above is
 * this type's today, not what a flight on it will get once the new type flies. */
function RebuildNote({
  def,
  data,
  airline,
}: {
  def: AircraftPageDef;
  data: AircraftTypePageData;
  airline: string;
}) {
  const conv = conversionFrom(data.airline, def.family);
  if (!conv) return null;
  return (
    <p className="text-sm text-secondary mt-3">
      {airline} is rebuilding {def.short}s as {conv.short}s with Starlink. The first {conv.short}{" "}
      flight was {conv.firstRouteWords} on {formatFactDate(conv.firstFlight)},{" "}
      <a href={conv.flown.url} className={LINK} rel="noopener noreferrer" target="_blank">
        {reportedWords(conv)}
      </a>
      .{" "}
      <a href={`/fleet/${conv.slug}`} className={LINK}>
        The {airline} {conv.short} →
      </a>
    </p>
  );
}

function VariantsSection({ data }: { data: AircraftTypePageData }) {
  if (!data.variants || data.variants.length < 2) return null;
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>By variant</h2>{" "}
      <ul>
        {data.variants.map((v) => (
          <ShareBarRow key={v.label} label={v.label} n={v.starlink} total={v.total} />
        ))}
      </ul>
    </section>
  );
}

function PipelineSection({ def, data }: { def: AircraftPageDef; data: AircraftTypePageData }) {
  const p = data.pipeline;
  if (!p) return null;
  if (
    p.starlink_complete + p.in_mod + p.verification_needed === 0 &&
    p.tails.length === 0 &&
    data.starlink === 0
  )
    return null;
  const queued = p.tails.filter((t) => t.state === "scheduled").length;
  const stations = stationKey(p.tails.map((t) => t.mod_location));
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>{def.short} install pipeline</h2>{" "}
      <p className="text-sm text-secondary leading-relaxed">{sheetComparison(p, data.starlink)}</p>{" "}
      <PipelineBar
        complete={p.starlink_complete}
        verifying={p.verification_needed}
        inMod={p.in_mod}
        queued={queued}
        total={p.total}
      />{" "}
      {p.rows.length > 1 && (
        <ul className="grid sm:grid-cols-2 gap-x-4 gap-y-1 text-sm text-secondary mt-3">
          {p.rows.map((r) => {
            const name = sheetTypeName(r.type_code);
            // Two sheet columns can share a name (789, 789L): the code tells them apart.
            const shared = p.rows.filter((o) => sheetTypeName(o.type_code) === name).length > 1;
            return (
              <Fragment key={r.type_code}>
                <li>
                  {shared && r.type_code !== name ? `${name} (${r.type_code})` : name}:{" "}
                  {fmt(r.starlink_complete)} of {fmt(r.total)} complete
                  {r.in_mod > 0 ? `, ${fmt(r.in_mod)} being installed` : ""}
                  {r.verification_needed > 0
                    ? `, ${fmt(r.verification_needed)} awaiting verification`
                    : ""}
                </li>{" "}
              </Fragment>
            );
          })}
        </ul>
      )}{" "}
      {p.tails.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-3">
          {p.tails.map((t) => (
            <Fragment key={t.tail}>
              <PipelineTailChip row={t} anchorBase="/fleet" />{" "}
            </Fragment>
          ))}
        </div>
      )}{" "}
      {p.movements.length > 0 && <MovementsPanel movements={p.movements} anchorBase="/fleet" />}{" "}
      {stations && <p className="text-xs text-muted mt-3">Install stations: {stations}</p>}
    </section>
  );
}

const PACE_BAR_PX = 48;

/** How fast the type is being fitted: the last 90 days in three bars, the
 * backtested two-month range, then the airline's own date. */
function PaceSection({
  def,
  outlook,
  airline,
}: {
  def: AircraftPageDef;
  outlook: TypeOutlookRef | null;
  airline: string;
}) {
  if (!outlook) return null;
  const o = outlook.outlook;
  const blocks = paceBlocks(o);
  const peak = Math.max(...blocks.map((b) => b.installs));
  // Three bars for a handful of installs would draw noise as a trend.
  const drawn = blocks.reduce((sum, b) => sum + b.installs, 0) >= MIN_INSTALLS_FOR_PACE;
  const forecast = forecastSentence(o, outlook.now, outlook.quietSince);
  const target = targetSentence(o, airline);
  return (
    <section className={CARD} id="pace">
      <h2 className={H2_CARD}>How fast {def.short}s are getting Starlink</h2>{" "}
      <p className="text-sm text-secondary leading-relaxed">
        {foundSentence(o, def.short)}
        {outlook.quietSince && ` ${quietListSentence(outlook.quietSince)}`}
        {forecast ? ` ${forecast}` : ""}
      </p>{" "}
      {drawn && (
        <div
          className="mt-4 flex max-w-md items-end gap-2"
          role="img"
          aria-label={blocks.map((b) => `${b.label}: ${fmt(b.installs)}`).join(", ")}
        >
          {blocks.map((b, i) => (
            <Fragment key={b.label}>
              <div className="flex flex-1 flex-col items-center gap-1">
                <span className="text-xs text-secondary tabular-nums">{fmt(b.installs)}</span>{" "}
                <div
                  className={`w-full rounded-t bg-[var(--color-accent)] ${
                    i === blocks.length - 1 ? "opacity-80" : "opacity-40"
                  }`}
                  style={{ height: `${Math.max(2, (b.installs / peak) * PACE_BAR_PX)}px` }}
                />{" "}
                <span className="text-xs text-muted text-center">{b.label}</span>
              </div>{" "}
            </Fragment>
          ))}
        </div>
      )}{" "}
      {target && <p className="text-sm text-secondary leading-relaxed mt-4">{target}</p>}{" "}
      {peak > 0 && (
        <p className="text-xs text-muted mt-3">
          Counted by the day each aircraft joined our list.
          {forecast && o.status === "projected" && o.next60Days && o.next60Days.high < o.remaining
            ? " Our two-month range held in about two of three past checks."
            : ""}{" "}
          We don't forecast a finish date: the last aircraft of a type have come slower than the
          rest.
        </p>
      )}
    </section>
  );
}

function RecentSection({
  site,
  def,
  data,
}: { site: SiteConfig; def: AircraftPageDef; data: AircraftTypePageData }) {
  if (data.recentInstalls.length === 0) return null;
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>Recently added</h2>{" "}
      <ul className="text-sm text-secondary grid grid-cols-2 sm:grid-cols-3 gap-1">
        {data.recentInstalls.map((r) => (
          <Fragment key={r.tail}>
            <li>
              <a
                href={tailHref(site, r.tail) ?? `/fleet#t-${r.tail}`}
                className={`${LINK} font-mono text-xs`}
              >
                {r.tail}
              </a>{" "}
              <span className="text-muted">{shortDate(r.date.slice(0, 10))}</span>
            </li>{" "}
          </Fragment>
        ))}
      </ul>{" "}
      <p className="text-xs text-muted mt-3">
        The day each joined our list.
        {data.firstSeen &&
        !data.recentInstalls.some((r) => r.date.slice(0, 10) === data.firstSeen?.slice(0, 10))
          ? ` The first ${def.short} was ${shortDate(data.firstSeen.slice(0, 10))}.`
          : ""}
      </p>
    </section>
  );
}

function RoutesSection({ def, data }: { def: AircraftPageDef; data: AircraftTypePageData }) {
  if (data.routes.length === 0) return null;
  const { departures, pairs } = data.routeTotals;
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>Where Starlink {def.short}s fly in the next 48 hours</h2>{" "}
      <p className="text-sm text-muted mb-3">
        {fmt(departures)} scheduled {departures === 1 ? "departure" : "departures"} on {fmt(pairs)}{" "}
        {pairs === 1 ? "route" : "routes"}
        {data.routes.length < pairs ? ". The busiest:" : "."}
      </p>{" "}
      <ul className="text-sm text-secondary grid sm:grid-cols-2 gap-x-4 gap-y-1">
        {data.routes.map((r) => (
          <Fragment key={`${r.origin}-${r.destination}`}>
            <li>
              {r.href ? (
                <a href={r.href} className={`${LINK} font-mono text-xs`}>
                  {r.origin} → {r.destination}
                </a>
              ) : (
                <span className="font-mono text-xs">
                  {r.origin} → {r.destination}
                </span>
              )}{" "}
              <span className="text-muted tabular-nums">
                {fmt(r.departures)} {r.departures === 1 ? "departure" : "departures"}
              </span>
            </li>{" "}
          </Fragment>
        ))}
      </ul>
    </section>
  );
}

/** Every tail of the type as a row: what each square above jumps to, and the
 * way in for a finger or a keyboard, which the 12px squares are not. Last on
 * the page, so nothing a reader came for sits below a long list. */
function TailsSection({
  site,
  def,
  data,
  airline,
}: { site: SiteConfig; def: AircraftPageDef; data: AircraftTypePageData; airline: string }) {
  if (data.tails.length === 0) return null;
  const ownPages = data.tails.every((t) => tailHref(site, t.tail));
  const checksEveryTail = tenantCopy(data.airline).checksEveryTail;
  const labels = providerLabels(checksEveryTail ? "tail" : "type");
  // Where no source names the equipped aircraft, the card above can say "we
  // list none by tail yet"; this list is the fleet list, not a list of those.
  const all = `All ${fmt(data.tails.length)}${checksEveryTail ? "" : " on our fleet list, with or without Starlink"}`;
  return (
    <section className={`${CARD} relative`} id="tails">
      <SkipLink to="tails-end">Skip the tail list</SkipLink>{" "}
      <h2 className={H2_CARD}>{`${airline} ${def.short} tail numbers`}</h2>{" "}
      <p className="text-sm text-muted mb-3">
        {`${all}, in the order of the squares above. Click one ${
          ownPages
            ? "for its page: Starlink status, checks and flights."
            : "to open it on FlightAware."
        }`}
      </p>{" "}
      <TypeTailList tails={data.tails} labels={labels} tailHref={(tail) => tailHref(site, tail)} />{" "}
      <SkipTarget id="tails-end">End of the tail list.</SkipTarget>
    </section>
  );
}

function dominantOther(data: AircraftTypePageData): WifiProvider | null {
  const others = (["viasat", "panasonic", "thales", "none"] as const).filter(
    (p) => data.providers[p] > 0
  );
  return others.sort((a, b) => data.providers[b] - data.providers[a])[0] ?? null;
}

function FlightsSection({
  def,
  data,
  answer,
}: {
  def: AircraftPageDef;
  data: AircraftTypePageData;
  answer: AircraftAnswer;
}) {
  const starlinkOnly = data.flightNumbersScope === "starlink_only";
  if (data.flightNumbers.length < (starlinkOnly ? 3 : 1)) return null;
  const expect = dominantOther(data);
  const a = article(def.short);
  const rebuilt = conversionFrom(data.airline, def.family);
  const caption = starlinkOnly
    ? `Flights that recently had a Starlink ${def.short}.`
    : SHARE_KINDS.has(answer.kind)
      ? "Most frequent in the last 30 days."
      : rebuilt
        ? // A rebuilt one may fly these with Starlink, and nothing we read
          // tells the two apart until its tail is checked.
          `Flights that usually get ${a} ${def.short}. Some may get a rebuilt ${rebuilt.short} with Starlink instead, so check your flight.`
        : expect === "none"
          ? `Flights that usually get ${a} ${def.short}, so expect no Wi-Fi.`
          : expect
            ? `Flights that usually get ${a} ${def.short}, so expect ${PROVIDER_NAMES[expect]} Wi-Fi rather than Starlink.`
            : `Flights that usually get ${a} ${def.short}.`;
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>
        {starlinkOnly ? "Recent flights" : `Flights that use the ${def.short}`}
      </h2>{" "}
      <p className="text-sm text-muted mb-3">{caption}</p>{" "}
      <ul className="flex flex-wrap gap-x-3 gap-y-2 font-mono text-xs">
        {data.flightNumbers.map((f) => (
          <Fragment key={f.flightNumber}>
            <li>
              <a href={f.href} className={LINK}>
                {f.flightNumber}
              </a>
            </li>{" "}
          </Fragment>
        ))}
      </ul>
    </section>
  );
}

function CaveatReport({ caveat }: { caveat: ProgrammeExclusionCaveat }) {
  if (!caveat.report) return null;
  return (
    <>
      {" "}
      <a href={caveat.report.url} className={LINK} rel="noopener noreferrer" target="_blank">
        {caveat.report.label}
      </a>
    </>
  );
}

/** A dated fact as the page states it: its day, its words, its source, and
 * what we hold since any day it named has passed. */
function FactLine({ fact }: { fact: RolloutFact }) {
  return (
    <>
      {fact.asOf && <span className="text-muted">{formatFactDate(fact.asOf)} · </span>}
      {capitalize(factText(fact))}{" "}
      <a href={fact.source.url} className={LINK} rel="noopener noreferrer" target="_blank">
        {fact.source.label}
      </a>
      {passedGoalSuffix(fact)}
    </>
  );
}

/** A subfleet of the type the airline announced with Starlink, with the
 * release that says so. */
interface SubfleetAnswer {
  sub: AnnouncedSubfleet;
  fact: RolloutFact;
  /** Our tails of the type the fleet sheet lists in it, in the squares' order. */
  tails: FleetTail[];
}

/** The release is found by its source: one release, one stored fact. */
function subfleetAnswers(
  data: AircraftTypePageData,
  facts: readonly RolloutFact[]
): SubfleetAnswer[] {
  return announcedSubfleets(data.airline, data.family).flatMap((sub) => {
    const fact = facts.find((f) => f.source.url === sub.source.url);
    if (!fact) return [];
    const listed = new Set(data.subfleets?.find((s) => s.code === sub.code)?.tails ?? []);
    return [{ sub, fact, tails: data.tails.filter((t) => listed.has(t.tail)) }];
  });
}

/**
 * United's Coastliner, by its own name: whether it has Starlink in the
 * airline's dated words, which of our planes the fleet sheet puts in it and
 * what each answers today, and how a flight on one gets its answer. Our
 * checks of these planes before the subfleet flew can read another provider,
 * which the code stops counting from its service day (announced-subfleets.ts);
 * the note under the list says which side of that day the page is on.
 */
function SubfleetSection({
  site,
  def,
  answer: { sub, fact, tails },
  airline,
  flightHref,
}: {
  site: SiteConfig;
  def: AircraftPageDef;
  answer: SubfleetAnswer;
  airline: string;
  flightHref: string;
}) {
  const labels = providerLabels("tail");
  const unlit = tails.filter((t) => !isStarlinkProvider(t.provider)).length;
  const serviceDay = formatFactDate(sub.serviceFrom);
  const inService = Date.now() / 1000 >= serviceFromSec(sub);
  return (
    <section className={`${CARD} scroll-mt-4`} id={sub.name.toLowerCase()}>
      <h2 className={H2_CARD}>{`Does the ${airline} ${sub.name} have Starlink?`}</h2>{" "}
      <p className="text-sm text-secondary leading-relaxed">
        <strong className="text-primary">{`Yes, per ${airline}.`}</strong> <FactLine fact={fact} />
      </p>{" "}
      {tails.length > 0 && (
        <>
          <p className="text-sm text-secondary leading-relaxed mt-3">
            {`The fleet sheet lists ${tails.length === 1 ? "one" : fmt(tails.length)} of our ${def.short}s as ${sub.name}s. What each answers on this site today:`}
          </p>{" "}
          <ul className="text-sm text-secondary grid sm:grid-cols-2 gap-x-4 gap-y-1 mt-2">
            {tails.map((t) => (
              <Fragment key={t.tail}>
                <li>
                  <a
                    href={tailHref(site, t.tail) ?? `/fleet#t-${t.tail}`}
                    className={`${LINK} font-mono text-xs`}
                  >
                    {t.tail}
                  </a>{" "}
                  <span className="text-muted">{tailLabel(t, labels)}</span>
                </li>{" "}
              </Fragment>
            ))}
          </ul>{" "}
          {unlit > 0 && (
            <p className="text-xs text-muted mt-3">
              {inService
                ? `A reading of another Wi-Fi provider from our checks before ${serviceDay} no longer counts against a ${sub.name}.`
                : `Our checks of these planes so far were made before ${sub.name} service. From ${serviceDay}, a reading of another Wi-Fi provider made before that day no longer counts against a ${sub.name}.`}
            </p>
          )}
        </>
      )}{" "}
      <p className="text-sm text-secondary leading-relaxed mt-3">
        {`${airline}'s release names no flight numbers. Once ${article(sub.name)} ${sub.name} is assigned to a flight, a day or two ahead, our flight check answers from that plane's own status; before then, it gives odds from the planes that flew that flight recently.`}{" "}
        <a href={flightHref} className={LINK}>
          Check your flight →
        </a>
      </p>
    </section>
  );
}

function FactsSection({
  facts,
  airline,
  caveat,
}: {
  facts: RolloutFact[];
  airline: string;
  /** Set on a type the airline's own statements do not square with. */
  caveat: ProgrammeExclusionCaveat | null;
}) {
  if (facts.length === 0) return null;
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>What {airline} has said</h2>{" "}
      <ul className="space-y-3">
        {facts.map((f) => (
          <li
            key={f.source.url + (f.asOf ?? "")}
            className="text-sm text-secondary leading-relaxed"
          >
            <FactLine fact={f} />{" "}
          </li>
        ))}
      </ul>{" "}
      {caveat && (
        <p className="mt-4 border-t border-subtle pt-3 text-sm text-secondary leading-relaxed">
          <strong className="text-primary">How this fits the answer above.</strong> {caveat.text}
          <CaveatReport caveat={caveat} />
        </p>
      )}
    </section>
  );
}

function SpecsSection({ def, spec }: { def: AircraftPageDef; spec: AircraftSpec | null }) {
  if (!spec) return null;
  const range = rangeMiles(spec);
  const rows: Array<[string, string]> = [
    ["Seats", String(spec.seats)],
    ...(range ? [["Max range", `${range.value} ${range.unit}`] as [string, string]] : []),
    ["First flight", firstFlight(spec)],
    ["Engines", spec.engines],
  ];
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>The {def.name}</h2>{" "}
      <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <div>
              <dt className="text-xs text-muted">{k}</dt>{" "}
              <dd className="text-secondary tabular-nums">{v}</dd>
            </div>{" "}
          </Fragment>
        ))}
      </dl>
    </section>
  );
}

function SiblingsSection({
  siblings,
  airline,
}: {
  siblings: AircraftTypeSibling[];
  airline: string;
}) {
  if (siblings.length === 0) return null;
  const sorted = [...siblings].sort(
    (a, b) => b.starlink / b.total - a.starlink / a.total || b.total - a.total
  );
  return (
    <section className={CARD}>
      <h2 className={H2_CARD}>Other {airline} aircraft</h2>{" "}
      <ul className="grid sm:grid-cols-2 gap-x-8">
        {sorted.map((s) => (
          <ShareBarRow
            key={s.slug}
            label={s.short}
            href={`/fleet/${s.slug}`}
            n={s.starlink}
            total={s.total}
            status={s.outsideProgramme?.label}
            per={s.per}
          />
        ))}
      </ul>
    </section>
  );
}

export default function AircraftTypePage({
  site,
  pageLinks,
  currentPath,
  def,
  data,
  answer,
  facts,
  faq,
  siblings,
  lastUpdated,
  checkFlight,
  spec,
  outlook = null,
  targetNotes,
  speed = null,
}: AircraftTypePageProps) {
  const airline = tenantCopy(data.airline).airline;
  const target = typeTargetFact(data.airline, def, facts);
  // Above the fold only where the answer is "not yet"; it then leaves the
  // facts list so the page states it once besides the FAQ.
  const headerTarget = target?.asOf && TARGET_IN_HEADER.has(answer.kind) ? target : null;
  // A rebuilt type has no date of its own, so the fleet-wide one isn't listed
  // beside the number to be rebuilt.
  const setAside = conversionFrom(data.airline, def.family)
    ? targetFact(facts, def.slug)
    : headerTarget;
  // The flight form's card, as the answer's line jumps to it.
  const flightCardId =
    answer.shareLine && checkFlight && hasFleetAnswerNote(site) ? FLIGHT_CARD_ID : null;
  // Each states its release, which then leaves the facts list.
  const subfleets = subfleetAnswers(data, facts);
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        eyebrow={
          <nav aria-label="Breadcrumb">
            <a href="/fleet" className="hover:text-accent transition-colors">
              Fleet
            </a>{" "}
            › {def.name}
          </nav>
        }
        title={
          <>
            Does the {airline} {def.short} have Starlink?
          </>
        }
      />

      <div className="relative max-w-3xl mx-auto w-full mb-8">
        <Header
          site={site}
          def={def}
          data={data}
          answer={answer}
          airline={airline}
          lastUpdated={lastUpdated}
          target={headerTarget}
          targetNotes={targetNotes}
          flightCardId={flightCardId}
        />{" "}
        {answer.shareLine && (
          <section
            className={flightCardId ? `${CARD} scroll-mt-4` : CARD}
            id={flightCardId ?? undefined}
          >
            <h2 className={H2_CARD}>
              Flying on {article(def.short)} {def.short}?
            </h2>{" "}
            <p className="text-sm text-secondary leading-relaxed">{answer.shareLine}</p>{" "}
            {checkFlight && (
              <FlightSearchForm
                site={site}
                id="type-flight-search"
                submitLabel="Check my flight"
                prefillDate
                hideLabels
                className="mt-3"
              />
            )}
          </section>
        )}{" "}
        {subfleets.map((a) => (
          <Fragment key={a.sub.code}>
            <SubfleetSection
              site={site}
              def={def}
              answer={a}
              airline={airline}
              flightHref={flightCardId ? `#${flightCardId}` : "/check-flight"}
            />{" "}
          </Fragment>
        ))}
        {speed && (
          <section className={CARD}>
            <h2 className={H2_CARD}>Passengers' speed checks</h2>{" "}
            <SpeedFigureLine
              figure={speed}
              subject={`${airline}'s ${def.short} planes`}
              methodHref={speedMethodHref(site)}
            />
          </section>
        )}{" "}
        <PaceSection def={def} outlook={outlook} airline={airline} />{" "}
        <VariantsSection data={data} /> <PipelineSection def={def} data={data} />{" "}
        <RecentSection site={site} def={def} data={data} /> <RoutesSection def={def} data={data} />{" "}
        <FlightsSection def={def} data={data} answer={answer} />{" "}
        <FactsSection
          facts={facts.filter((f) => f !== setAside && !subfleets.some((a) => a.fact === f))}
          airline={airline}
          caveat={
            answer.kind === "not_in_programme"
              ? programmeExclusionCaveat(siteAirline(site).code)
              : null
          }
        />{" "}
        <SpecsSection def={def} spec={spec} />{" "}
        <Faq
          variant="card"
          structuredData={false}
          items={faq.map((item) => ({
            q: item.q,
            ld: item.a,
            a: item.aHtml ? (
              <>
                {item.aHtml.before}
                <a href={item.aHtml.href} className={LINK}>
                  {item.aHtml.linkText}
                </a>
                {item.aHtml.after}
              </>
            ) : (
              item.a
            ),
          }))}
        />{" "}
        <SiblingsSection siblings={siblings} airline={airline} />{" "}
        <TailsSection site={site} def={def} data={data} airline={airline} />{" "}
        <p className="text-sm text-muted text-center">
          {checkFlight ? (
            <a href="/check-flight" className={LINK}>
              Check your flight →
            </a>
          ) : (
            <a href="/fleet" className={LINK}>
              See the whole fleet →
            </a>
          )}
        </p>
      </div>
    </PageShell>
  );
}
