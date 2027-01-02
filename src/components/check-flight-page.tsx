import { aheadOn, hasAheadShares } from "../airlines/ahead-shares";
import { answerFromLine, undatedLine } from "../airlines/aircraft-timing";
import { ownPlanes, partnerWifiUnknown } from "../airlines/partner-numbers";
import { AIRLINES, type AirlineConfig, type SiteConfig, siteAirline } from "../airlines/registry";
import { wholeStarlinkTypes } from "../airlines/starlink-basis";
import { aircraftTiming, listedWording } from "../api/check-flight-core";
import { answerPath, legQuery } from "../client/answer-path";
import {
  type AnswerContext,
  CALENDAR_OFFER_ID,
  type FlightAnswer,
  answerShown,
  calendarOffered,
  datePassed,
  renderFlightAnswer,
} from "../client/flight-answer";
import type { Cities, LegOdds } from "../client/leg-odds";
import type { NextFlightAsk } from "../client/next-flight";
import { type AnswerKind, answerKind } from "../client/view-count";
import type { PopularFlight } from "../database/database";
import type { RouteLineMiss } from "../observability/view-words";
import type { ReportLeg } from "../server/flown-report";
import { SEATBACK_LIVE_TV_COPY } from "../utils/aircraft-specs";
import { toIata } from "../utils/airport-code";
import { airportCity } from "../utils/airport-places";
import { AIRPORT_TZ, airportTimezone, flightDateWindow } from "../utils/airport-tz";
import { article } from "../utils/grammar";
import { watchFeedEnabled } from "../utils/ics";
import { PopularFlightsLinks } from "./atoms";
import { briefAnswer, briefOpening, briefOtherDates } from "./check-flight/brief";
import { DayList } from "./check-flight/day-list";
import {
  ExtensionLine,
  HIDDEN_WHERE_EXTENSION_LINE,
  offersExtensionLine,
} from "./check-flight/extension-line";
import { FlightFactBlocks } from "./check-flight/fact-blocks";
import {
  NONE_YET,
  SWAP_CAVEAT,
  firmAnswer,
  firmLead,
  unheldAnswer,
  unheldDateHref,
  unheldSentence,
} from "./check-flight/firm-lead";
import { type FlightScoreFigures, FlightScoreLine } from "./check-flight/flight-score";
import { FlownAnswerPanel, NotWorkingNote } from "./check-flight/flown-answer";
import { FlownReportPanel } from "./check-flight/flown-report";
import { LatestFlights, oddsWeighAll } from "./check-flight/latest-flights";
import { LegAnswers, undatedLegs } from "./check-flight/leg-answers";
import { PlaneSwapNote } from "./check-flight/plane-swap";
import type {
  DatedAnswer,
  FlightFacts,
  FlownAnswer,
  InvalidFlightQuery,
  PlaneSwap,
  UnheldDeparture,
} from "./check-flight/types";
import { BOOKING_CHECK, type UnseenFlight, unseenLead, unseenRule } from "./check-flight/unseen";
import {
  oddsPartnerNote,
  otherDatesLine,
  typeSettled,
  undatedOpening,
  usualAnswer,
  withLeftNote,
} from "./check-flight/usual";
import { Faq, type FaqEntry, JsonLd, breadcrumbJsonLd, scriptSafeJson } from "./faq";
import { FlightSearchForm } from "./flight-search-form";
import { freeAccess } from "./is-starlink-free-page";
import {
  ClientScriptTag,
  LINK,
  type Link,
  PageHeader,
  PageShell,
  Panel,
  Section,
  SectionTitle,
} from "./layout";
import { OddsNoteLine, OddsNoteText } from "./odds-note";
import {
  longDate,
  monthDay,
  wholeDates,
  zonedDeparture,
  zonedIsoDate,
  zonedWeekdayName,
} from "./ui/format";

export type {
  AssignedDeparture,
  DatedAnswer,
  FlightFacts,
  InvalidFlightQuery,
} from "./check-flight/types";

/** After the link to a day we hold no plane for. */
const LOOK_UP_NOTE = "and we'll look for its plane right away.";

interface CheckFlightPageProps {
  site: SiteConfig;
  flight?: FlightFacts;
  /** A well-formed number we hold no rows for: no facts to show, but the page
   * still names it and keeps it in the form rather than dropping what was typed. */
  unknownFlight?: string;
  /** Beside `unknownFlight`: its block's type rule says yes, and we never saw it fly. */
  unseen?: UnseenFlight;
  /** Beside `unknownFlight`, where no such rule answers: we never saw it fly. */
  neverSeen?: boolean;
  /** Beside `unknownFlight`, where planes without Starlink alone fly it: its
   * odds, and why. */
  outsideOdds?: string;
  /** Beside `unknownFlight`: a partner flies the number, or may, and we never
   * saw one of the airline's own planes on it. */
  partner?: boolean;
  invalid?: InvalidFlightQuery;
  /** Address-bar text that was no flight of this site, exactly as typed, kept
   * in the form so the traveller corrects it rather than types it again. */
  typed?: string;
  /** The day asked about beside `invalid`, kept in the form: the notice asks
   * for another entry, and its answer should be for that day, not today. */
  askedDate?: string;
  dated?: DatedAnswer;
  /** Asked with no airport: the odds of each of the number's legs (pageLegOdds). */
  legOdds?: LegOdds[];
  /** What the rows of a yes or no need and its body leaves out (legRowFacts). */
  rowFacts?: Pick<AnswerContext, "legsAtEnds" | "planeTypes">;
  /** The date has passed and this host answers past flights: what our stored
   * rows say flew it, shown in place of the answer card. */
  flown?: FlownAnswer;
  /** Rendered on the generic (non-permalink) page only — permalinks link
   * laterally via siblings instead. */
  popular?: PopularFlight[];
  pageLinks?: Link[];
  currentPath?: string;
  /** FAQPage rich results are ignored on noindex URLs; keep the markup off them. */
  noindex?: boolean;
  /** The flight-change notice's public key; absent while its switch is off. */
  noticeKey?: string;
  /** Legs that take "Did it have Starlink?" answers or show them; absent for none. */
  flownReports?: ReportLeg[];
  /** The stored flight score, on United's site alone; absent when none may be quoted. */
  flightScore?: FlightScoreFigures;
}

/** Zone → concatenated IATA codes; a third the bytes of the flat map, and the
 * browser re-check needs every airport a flight might leave from. */
const AIRPORT_ZONES: Record<string, string> = (() => {
  const byZone: Record<string, string> = {};
  for (const [iata, zone] of Object.entries(AIRPORT_TZ)) byZone[zone] = (byZone[zone] ?? "") + iata;
  return byZone;
})();

/**
 * AIRPORT_ZONES for one page's re-check, plus any of the page's own airports
 * that only the register places, so the browser prints the local times the
 * server did. The very object when there is none: a page whose airports are
 * all hand-placed sends the bytes it always sent.
 */
export function zonesForPage(airports: Array<string | null | undefined>): Record<string, string> {
  let zones = AIRPORT_ZONES;
  for (const raw of new Set(airports)) {
    const code = toIata(raw);
    const zone = Object.hasOwn(AIRPORT_TZ, code) ? undefined : airportTimezone(code);
    if (!zone) continue;
    if (zones === AIRPORT_ZONES) zones = { ...AIRPORT_ZONES };
    zones[zone] = (zones[zone] ?? "") + code;
  }
  return zones;
}

/** What a look-up of an undated page's departure is worded with, by the page's
 * script and by the server's read of that day's stored answer (day-said.ts). */
export function nextFlightAsk(
  cfg: AirlineConfig,
  flightNumber: string,
  next: UnheldDeparture,
  unfinishedTypes: string[],
  nowSec: number
): NextFlightAsk {
  const wholeTypes = wholeStarlinkTypes(cfg, unfinishedTypes);
  return {
    flightNumber,
    airlineName: cfg.name,
    daysOut: flightDateWindow(next.date, nowSec)?.daysOut ?? 0,
    next,
    listedStatus: listedWording(cfg).status,
    ...(wholeTypes ? { wholeTypes } : {}),
    ...(hasAheadShares(cfg.code) ? { aheadShares: cfg.code } : {}),
  };
}

export function answerContext(
  site: SiteConfig,
  dated: DatedAnswer,
  flight?: FlightFacts
): AnswerContext {
  const cfg = siteAirline(site);
  const origin = dated.leg?.origin ?? flight?.routes[0]?.departure_airport ?? null;
  const originZone = origin ? (airportTimezone(origin) ?? null) : null;
  const otherZones = dated.leg?.origin
    ? []
    : [
        ...new Set(
          (flight?.routes ?? []).map((r) => airportTimezone(r.departure_airport) ?? originZone)
        ),
      ].filter((zone): zone is string => !!zone && zone !== originZone);
  const partners = site.features.tailPages ? (cfg.operatingPartners ?? []) : [];
  const wholeTypes = wholeStarlinkTypes(cfg, dated.unfinishedTypes ?? []);
  return {
    flightNumber: dated.flightNumber,
    date: dated.date,
    daysOut: dated.daysOut,
    ...(dated.laterInstalls ? { laterInstalls: dated.laterInstalls } : {}),
    origin,
    originZone,
    ...(otherZones.length ? { otherZones } : {}),
    nowSec: Math.floor(Date.now() / 1000),
    airlineName: cfg.name,
    listedStatus: listedWording(cfg).status,
    ...(wholeTypes ? { wholeTypes } : {}),
    aircraftTiming: aircraftTiming(cfg),
    ...(hasAheadShares(cfg.code) ? { aheadShares: cfg.code } : {}),
    zoneFor: (code) => airportTimezone(code),
    liveTv: site.features.liveTvPage ? SEATBACK_LIVE_TV_COPY : null,
    watchEnabled: watchFeedEnabled(site),
    routePlannerEnabled: site.features.routePlannerPage,
    tailPages: site.features.tailPages,
    ...(partners.length ? { partnerOperators: partners.map((p) => AIRLINES[p].name) } : {}),
    host: site.canonicalHost,
    shareUrl: datedAnswerUrl(site, dated),
    ...(dated.leg ? { leg: dated.leg } : {}),
    ...(dated.dayLegs?.length ? { dayLegs: dated.dayLegs } : {}),
    ...(dated.seenAt ? { seenAt: dated.seenAt } : {}),
    ...(dated.leftOn?.length ? { leftOn: dated.leftOn } : {}),
    ...(dated.assignedLeg ? { assignedLeg: dated.assignedLeg } : {}),
    ...(dated.routeNext?.length ? { routeNext: dated.routeNext } : {}),
    ...(dated.routeDropped?.length ? { routeDropped: dated.routeDropped } : {}),
    ...(dated.routeUnread ? { routeUnread: dated.routeUnread } : {}),
    ...(dated.oddsNote ? { oddsNote: dated.oddsNote } : {}),
    ...(dated.lowOddsNote ? { lowOddsNote: dated.lowOddsNote } : {}),
    ...(dated.movedNote ? { movedNote: dated.movedNote } : {}),
    ...(dated.oddsRest ? { oddsRest: dated.oddsRest } : {}),
    ...(dated.usualPlane ? { usualPlane: dated.usualPlane } : {}),
    ...(dated.usualPlanes ? { usualPlanes: dated.usualPlanes } : {}),
    ...(dated.unseen ? { unseen: dated.unseen } : {}),
  };
}

/** The dated answer's own address: the canonical host and path, the leg kept. */
function datedAnswerUrl(site: SiteConfig, dated: DatedAnswer): string {
  const leg = legQuery(dated.leg);
  const path = `/check-flight/${encodeURIComponent(dated.flightNumber)}/${encodeURIComponent(dated.date)}`;
  return `https://${site.canonicalHost}${path}${leg ? `?${leg}` : ""}`;
}

/** Two airports to type on a site whose airline flies seats sold under other
 * airlines' numbers (LH7600 is a United plane). Those blocks are neither
 * published nor all one airline's, so the notice never claims to know one. */
const PARTNER_TICKET_ROUTE: Partial<Record<string, string>> = { UA: "IAH-FRA", AS: "SEA-ANC" };

function InvalidQueryNotice({
  invalid,
  example,
  partnerRoute,
  shortName,
  showRoutePlanner,
  showFleet,
}: {
  invalid: InvalidFlightQuery;
  example: string;
  partnerRoute: string | undefined;
  shortName: string;
  showRoutePlanner: boolean;
  showFleet: boolean;
}) {
  const quoted = invalid.query ? `“${invalid.query}”` : "That";
  const { elsewhere } = invalid;
  return (
    <div className="mb-4 rounded border border-subtle bg-surface-elevated p-4 text-sm">
      {invalid.numberNote ? (
        <p className="text-primary">{`${quoted} uses a retired code. ${invalid.numberNote}`}</p>
      ) : invalid.reason === "other-carrier" ? (
        <>
          {invalid.operatedAs ? (
            <p className="text-primary">
              {invalid.operatedAs.sole
                ? `${quoted} uses the code of a regional airline that flies for ${shortName}. We look those flights up by ${shortName}'s number, usually the same digits: `
                : `${quoted} uses the code of a regional airline that flies for ${shortName} and for other airlines. If it is ${article(shortName)} ${shortName} flight, we look it up by ${shortName}'s number, usually the same digits: `}
              <a href={invalid.operatedAs.href} className={LINK}>
                {`check ${invalid.operatedAs.flight}`}
              </a>
              .
            </p>
          ) : (
            <p className="text-primary">
              {`${quoted} isn't ${article(shortName)} ${shortName} flight number. This site checks ${shortName} flights only.`}
            </p>
          )}{" "}
          {invalid.didYouMean && (
            <p className="mt-2 text-secondary">
              {`${shortName} flight numbers start with ${invalid.didYouMean.replace(/\d+$/, "")}. `}
              <a href={`/check-flight/${invalid.didYouMean}`} className={LINK}>
                {`Check ${invalid.didYouMean}`}
              </a>
              ?
            </p>
          )}{" "}
          {partnerRoute &&
            !invalid.operatedAs &&
            !invalid.didYouMean &&
            elsewhere?.kind !== "sister" && (
              <p className="mt-2 text-primary">
                {`If your booking says “operated by ${shortName}”, the same flight has ${article(shortName)} ${shortName} number too. To find it, type its two airport codes in the box, like `}
                <span className="whitespace-nowrap font-mono">{partnerRoute}</span>.
              </p>
            )}{" "}
          {elsewhere && (
            // A deliberate cross-site mention, marked like the footer's.
            <p data-cross-site-links className="mt-2 text-secondary">
              {elsewhere.kind === "hub" && "Our "}
              {elsewhere.kind === "airlines" && "We don't track every airline. "}
              <a href={elsewhere.href} className={LINK}>
                {elsewhere.label}
              </a>
              {elsewhere.kind === "hub" ? " checks flights of the other airlines we track." : "."}
            </p>
          )}
        </>
      ) : invalid.reason === "place" && invalid.place?.board ? (
        <>
          <p className="text-primary">
            {`${quoted} reads as an airport code. ${invalid.place.codes[0]}'s page lists ${shortName} departures for today and tomorrow, so it can't show ${longDate(invalid.place.board.date)}. To check a flight that day, enter its number, like `}
            <span className="font-mono">{example}</span>.
          </p>{" "}
          <p className="mt-2 text-secondary">
            <a href={invalid.place.board.href} className={LINK}>
              {`See ${invalid.place.codes[0]} departures today and tomorrow`}
            </a>
          </p>
        </>
      ) : invalid.reason === "ship" ? (
        <p className="text-primary">
          {`${quoted} reads as a ship number, and no ${shortName} plane we track carries ship ${invalid.ship}. Flight trackers such as FlightAware show each flight's tail number, which starts with N. Enter that, or the flight number, like `}
          <span className="font-mono">{example}</span>.
        </p>
      ) : invalid.reason === "place" && invalid.place ? (
        <p className="text-primary">
          {invalid.place.kind === "route"
            ? `${quoted} reads as a route, ${invalid.place.codes[0]} to ${invalid.place.codes[1]}, and we have no ${shortName} flights on record between them. To check a flight, enter its number, like `
            : `${quoted} reads as an airport code, and we have no ${shortName} departures on record from ${invalid.place.codes[0]}. To check a flight, enter its number, like `}
          <span className="font-mono">{example}</span>.
        </p>
      ) : invalid.reason === "tail" ? (
        <p className="text-primary">
          {`${quoted} looks like an aircraft tail number, not a flight number, and it isn't one of the ${shortName} aircraft we track. Enter a flight number like `}
          <span className="font-mono">{example}</span>
          {showFleet ? (
            <>
              , or{" "}
              <a href="/fleet" className={LINK}>
                {`see every ${shortName} aircraft`}
              </a>
              .
            </>
          ) : (
            "."
          )}
        </p>
      ) : (
        <p className="text-secondary">
          {invalid.tooManyDigits && `${shortName} flight numbers have at most four digits. `}
          Try something like <span className="font-mono">{example}</span>.
        </p>
      )}{" "}
      {invalid.airportHint && showRoutePlanner && (
        <p className="mt-2 text-secondary">
          Looking for an airport or a route? Try the{" "}
          <a
            href={
              invalid.airportCode
                ? `/route-planner?origin=${invalid.airportCode}`
                : "/route-planner"
            }
            className={LINK}
          >
            route planner
          </a>
          .
        </p>
      )}
    </div>
  );
}

/** A flown date's panel as the view count's word: a Starlink plane on any
 * leg is a yes, as a partial answer is for a date ahead. */
function flownKind(flown: FlownAnswer): AnswerKind {
  if (flown.state !== "record") return "unknown";
  if (flown.departures.some((d) => d.starlink === true)) return "yes";
  return flown.departures.length > 0 && flown.departures.every((d) => d.starlink === false)
    ? "no"
    : "unknown";
}

const citiesOf = (legs: ReadonlyArray<{ origin: string; destination: string }>): Cities =>
  Object.fromEntries(
    [...new Set(legs.flatMap((l) => [l.origin, l.destination]))].flatMap((code) => {
      const city = airportCity(code);
      return city ? [[code, city]] : [];
    })
  );

/** The cities of a number's airports, for a card that may open on each of its legs. */
const withCities = (legs: ReadonlyArray<{ origin: string; destination: string }>) =>
  new Set(legs.map((l) => `${l.origin}-${l.destination}`)).size > 1
    ? { cities: citiesOf(legs) }
    : {};

/** The legs a dated answer may name. */
const datedLegs = ({ body, dayLegs }: DatedAnswer) =>
  [
    ...(body.flights ?? []).map((f) => ({
      origin: f.departure_airport,
      destination: f.arrival_airport,
    })),
    ...(body.legs ?? []),
    ...(dayLegs ?? []),
  ].map((l) => ({ origin: toIata(l.origin), destination: toIata(l.destination) }));

export default function CheckFlightPage({
  site,
  flight,
  unknownFlight,
  unseen,
  neverSeen = false,
  outsideOdds,
  partner = false,
  invalid,
  typed,
  askedDate,
  dated,
  legOdds,
  rowFacts,
  flown,
  popular = [],
  pageLinks,
  currentPath,
  noindex = false,
  noticeKey,
  flownReports,
  flightScore,
}: CheckFlightPageProps) {
  const cfg = siteAirline(site);
  const airlineName = flight?.airlineName ?? cfg.name;
  const host = site.canonicalHost;
  const fn = flight?.flightNumber ?? dated?.flightNumber ?? unknownFlight;
  const flightExample = fn ?? `${cfg.iata}123`;
  const shortName = cfg.shortName;
  const timing = aircraftTiming(cfg);

  const pageNowSec = Math.floor(Date.now() / 1000);
  const access = flown ? freeAccess(cfg.code) : null;
  // Beside the answer, never in it: travellers' own word on a flown leg.
  const reports =
    flownReports && dated ? (
      <Section bare id="flown-reports">
        <FlownReportPanel
          legs={flownReports}
          flightNumber={dated.flightNumber}
          date={dated.date}
          scope={{
            origin: dated.leg?.origin ?? null,
            destination: dated.leg?.destination ?? null,
          }}
        />
      </Section>
    ) : null;
  const routeLegs = (flight?.routes ?? []).map((r) => ({
    origin: toIata(r.departure_airport),
    destination: toIata(r.arrival_airport),
  }));
  const ctx = dated
    ? {
        ...answerContext(site, dated, flight),
        ...(legOdds ? { legOdds } : {}),
        ...rowFacts,
        ...(dated.leg ? {} : withCities([...datedLegs(dated), ...(legOdds ?? []), ...routeLegs])),
        ...(noticeKey ? { noticeKey } : {}),
      }
    : null;
  const answer: FlightAnswer | null = dated && ctx ? renderFlightAnswer(dated.body, ctx) : null;
  // A prediction near departure may firm up from the API's live schedule
  // lookup, which the server render deliberately skips.
  // An answer read back from the log is firm and may be hours old: the
  // browser asks as often as it did when this page served odds here.
  const refresh =
    !!ctx && !!answer && (!answer.firm || !!dated?.seenAt) && !datePassed(ctx) && ctx.daysOut <= 2;

  // Starlink gained or lost on the flight asked about is what a traveller who
  // checked before needs first. A swap that changed no answer, or was on one of
  // several flights, goes under the card: over it, two of these notes put the
  // answer below the middle of a phone's screen.
  const swaps = answer?.firm
    ? [...(dated?.swap ? [dated.swap] : []), ...(dated?.legSwaps ?? [])]
    : [];
  const swapAbove = swaps.find(
    (s) => (!s.leg || !!dated?.leg) && (s.change === "gained" || s.change === "lost")
  );
  const swapsBelow = swaps.filter((s) => s !== swapAbove);
  const swapId = (s: PlaneSwap) =>
    s === dated?.swap ? undefined : `plane-swap-${(s.leg?.dep ?? s.to).toLowerCase()}`;

  // Beside a yes or no for another of the date's flights: those whose planes we
  // don't know, which the browser looks up as their own pages would.
  const lookUpLegs =
    ctx && answer && !flown && !refresh && !datePassed(ctx) && ctx.daysOut <= 2
      ? answer.unknownLegs
      : undefined;

  // What the homepage's "Your flights" compares a later answer with
  // (src/client/recent-checks.ts): only for an answer worth coming back to.
  const seen =
    dated && ctx && answer && !dated.body.error && !datePassed(ctx)
      ? answerShown(answer, dated.body)
      : null;

  // What the page's one answer says, for the view count (src/client/view-count.ts).
  const viewKind = flown
    ? flownKind(flown)
    : answer && dated
      ? answerKind(answer.tone, !!dated.body.error)
      : null;

  // Why a no or odds view drew no route line, sent with its count: a flown
  // panel stands in for the card and never carries one.
  const viewMiss: RouteLineMiss | undefined =
    viewKind === "no" || viewKind === "likely" ? (flown ? "flown" : answer?.routeMiss) : undefined;

  // Beside an answer, not an error: the reader who just checked one flight is
  // the one who next searches Google Flights, where the extension marks them all.
  const extensionLine = !!answer && !flown && !dated?.body.error && offersExtensionLine(site);

  const accuracyCopy =
    cfg.verifierBackend === "united"
      ? "For an aircraft's Wi-Fi we go by our checks of united.com and by a community fleet sheet. We match aircraft to flights using flight schedule data."
      : cfg.verifierBackend === "alaska-json"
        ? `We combine ${shortName}'s own status data, public fleet data and the aircraft seen on each flight.`
        : "We combine public fleet data, rollout updates and the aircraft seen on each flight.";
  // A date brings one of these an answer only if one of its own planes shows.
  // Alaska's numbers that our records show on one are no partner's; United's
  // charters share theirs, so the odds there say whose planes they are about.
  const oddsPartners = flight ? oddsPartnerNote(flight) : null;
  const partnersFly = !!fn && (flight ? !!flight.typeRule?.partner || !!oddsPartners : partner);
  const faq: FaqEntry[] = [
    {
      q: `How do I check if ${fn ?? `my ${shortName} flight`} has Starlink?`,
      a: partnersFly
        ? `Pick your travel date above. If we see one of ${ownPlanes(fn)} on the flight, the answer comes from that plane. ${partnerWifiUnknown(fn)}`
        : fn
          ? `Pick your travel date above. ${answerFromLine(timing, airlineName)} Before that, you get ${cfg.flightHistoryModel ? (outsideOdds || flight?.prediction?.rest || dated?.oddsRest ? `our Starlink odds for ${fn}` : `Starlink odds from recent ${fn} flights, weighted to the latest`) : `the share of the aircraft flying ${fn} that have Starlink`}.`
          : `Enter your flight number (for example ${flightExample}) and travel date above. We check the aircraft scheduled for that flight against our list of Starlink aircraft.`,
    },
    {
      q: "How accurate is this?",
      // A dated page says the swap caveat once, in the answer card.
      a: answer
        ? accuracyCopy
        : `${accuracyCopy} Aircraft can be swapped before departure, so check again on the day you fly.`,
    },
  ];

  const title = invalid
    ? invalid.numberNote || invalid.operatedAs
      ? `Look this flight up by its ${cfg.iata} number`
      : invalid.reason === "other-carrier"
        ? `Not ${article(shortName)} ${shortName} flight`
        : invalid.reason === "tail"
          ? `Not ${article(shortName)} ${shortName} aircraft we track`
          : invalid.reason === "place" && invalid.place?.board
            ? `${invalid.place.codes[0]} departures show today and tomorrow`
            : invalid.reason === "ship"
              ? `No ${shortName} plane we track is ship ${invalid.ship}`
              : invalid.reason === "place" && invalid.place
                ? invalid.place.kind === "route"
                  ? `No ${shortName} flights on record between ${invalid.place.codes[0]} and ${invalid.place.codes[1]}`
                  : `No ${shortName} departures on record from ${invalid.place.codes[0]}`
                : `${invalid.query ? `“${invalid.query}”` : "That"} isn't a flight number`
    : fn && flown
      ? `Did ${fn} have Starlink on ${monthDay(flown.date, pageNowSec)}?`
      : fn
        ? `Does ${fn} have Starlink Wi-Fi?`
        : `Does my ${shortName} flight have Starlink?`;
  // An assigned next departure with a settled aircraft opens the page; the
  // odds then describe the other dates instead of standing in for an answer.
  const assigned = !invalid && !answer ? (flight?.nextAssigned ?? null) : null;
  // The day lines above carry the verdict; this is the sentence that keeps the
  // first of them true, in the grey of a description. A green yes, for today,
  // was what a reader who flies tomorrow took away.
  // A departure expected sooner on a plane we have no answer for opens the page
  // in the assigned one's place: a later day's yes must not be the first word.
  // A cancelled one does so too where no plane is assigned.
  const unheld = !invalid && !answer ? (flight?.unheld?.[0] ?? null) : null;
  // That day's own page may have settled it from more of our rows.
  const ownPage = unheld && fn ? flight?.daySaid?.[unheldDateHref(fn, unheld)] : undefined;
  const settled = ownPage?.found;
  const noneYet = ownPage?.word === NONE_YET;
  const nextSentence =
    !flight || !unheld
      ? ""
      : settled
        ? `${settled.verdict}${settled.why}`
        : unheldSentence(flight, unheld, noneYet);
  const names = [cfg.shortName, cfg.name, airlineName];
  const otherDates =
    flight && (assigned || unheld)
      ? (briefOtherDates(flight, names) ?? withLeftNote(flight, otherDatesLine(flight, names)))
      : null;
  const opening = flight && briefOpening(flight, timing, airlineName, names);
  const lead = !flight
    ? null
    : assigned
      ? firmLead(flight, assigned, unheld, nextSentence)
      : unheld
        ? [nextSentence, otherDates, undatedLine(timing, airlineName)].filter(Boolean).join(" ")
        : null;
  const verdict =
    settled?.verdict ??
    (flight && unheld
      ? unheldAnswer(flight, unheld, noneYet)
      : assigned
        ? firmAnswer(assigned)
        : "");
  // The kind the lead reads as: a type's count is a no only where it counts
  // none of the type connected, as the usual answer reads the same count.
  const assignedKind: AnswerKind | null = unheld
    ? (settled?.kind ?? "unknown")
    : !assigned
      ? null
      : assigned.byType
        ? assigned.byType.probability <= 0
          ? "no"
          : "likely"
        : assigned.hasStarlink
          ? "yes"
          : "no";
  // Opened on a departure we hold no answer for, or one that only may be
  // cancelled (a look-up alone settles it), the page looks its plane up
  // itself once it is on a screen (src/client/next-flight.ts).
  const lookedUp =
    flight && unheld && !unheld.cancelled?.confirmed && !settled
      ? { next: unheld, sentence: nextSentence }
      : null;
  // A number that covers several flights opens on each of them, where one
  // opening isn't true of all.
  const legs =
    flight && !invalid && !answer && !flown ? undatedLegs(flight, legOdds, pageNowSec) : null;
  // A departure whose route we don't know is no leg's: it keeps its sentence.
  const unheldOnLeg = !!unheld && !!legs?.some((l) => l.unheld === unheld);
  // The number's one figure is true of none of them, and has no line here.
  const oddsDated =
    flight && legs?.some((l) => l.probability !== null && !l.usualPlane)
      ? flight.prediction?.rest
        ? `The chances are as of ${longDate(pageNowSec)}. ${flight.prediction.rest}`
        : `The chances weigh recent ${flight.flightNumber} flights, as of ${longDate(pageNowSec)}.`
      : "";
  const legsLead =
    flight && legs ? (
      <>
        <LegAnswers
          flightNumber={flight.flightNumber}
          legs={legs}
          days={flight.days ?? []}
          daySaid={flight.daySaid}
          cities={citiesOf(legs)}
          lookedUp={lookedUp?.next}
        />
        {!unheldOnLeg && unheld ? (
          <p
            {...(lookedUp ? { id: "next-flight", "aria-live": "polite", "aria-atomic": true } : {})}
            className="mx-auto mt-3 max-w-2xl text-sm text-secondary text-pretty"
          >
            <strong className="font-semibold">{verdict}</strong>
            <span id="next-flight-why">{nextSentence.slice(verdict.length)}</span>
          </p>
        ) : null}
        {!assigned && (
          <p className="mx-auto mt-3 max-w-2xl text-sm text-muted text-pretty">
            {`${oddsDated} ${oddsPartners ?? undatedLine(timing, airlineName)}`}
          </p>
        )}
      </>
    ) : null;
  // The day before the answer: most readers come from a search engine, with no
  // date asked, and would take the next departure's answer as their own.
  const days = lead && !legs ? (flight?.days ?? []) : [];
  const dek =
    invalid || answer || legs ? undefined : lead ? (
      <span
        {...(lookedUp ? { id: "next-flight", "aria-live": "polite", "aria-atomic": true } : {})}
        className="text-sm"
        data-verdict={assignedKind ?? undefined}
      >
        <strong className="font-normal">{verdict}</strong>
        {lookedUp ? (
          <>
            <span id="next-flight-why">{lookedUp.sentence.slice(verdict.length)}</span>
            <span id="next-flight-later">{lead.slice(lookedUp.sentence.length)}</span>
          </>
        ) : (
          lead.slice(verdict.length)
        )}
      </span>
    ) : opening ? (
      wholeDates(opening)
    ) : flight ? (
      `${wholeDates(undatedOpening(flight, pageNowSec))}${typeSettled(flight) || flight.typeRule?.saysWhen ? "" : ` ${oddsPartners ?? undatedLine(timing, airlineName)}`}`
    ) : fn && unseen ? (
      `${unseenLead(fn, unseen, pageNowSec)}. ${unseenRule(unseen)}`
    ) : fn && partner ? (
      `${neverSeen ? `We haven't seen ${fn} yet. ` : ""}${partnerWifiUnknown(fn)}`
    ) : fn && outsideOdds ? (
      `${outsideOdds} Pick your travel date to check ${fn}.`
    ) : fn && neverSeen ? (
      `We haven't seen ${fn} yet. ${BOOKING_CHECK} Then pick your travel date.`
    ) : fn ? (
      `Pick your travel date to check ${fn}.`
    ) : (
      "Enter your flight number and date to see whether your aircraft has Starlink."
    );
  // The assigned departure's dated page carries the calendar links; null where
  // no feed serves it (the hub, Qatar, a date already over at the airport). A
  // number seen on other legs too is asked for this one: that day's page would
  // offer the entry of its first.
  const ownLeg =
    assigned &&
    flight?.routes.some(
      (r) =>
        toIata(r.departure_airport) !== assigned.origin ||
        toIata(r.arrival_airport) !== assigned.destination
    )
      ? { o: assigned.origin, a: assigned.destination }
      : {};
  const assignedDate = assigned ? zonedIsoDate(assigned.departure, assigned.departureZone) : null;
  const nowSec = Math.floor(Date.now() / 1000);
  const calendarHref =
    fn &&
    assigned &&
    assignedDate &&
    calendarOffered({
      watchEnabled: watchFeedEnabled(site),
      date: assignedDate,
      daysOut: flightDateWindow(assignedDate, nowSec)?.daysOut ?? 0,
      nowSec,
      originZone: assigned.departureZone,
    })
      ? `${answerPath({ f: fn, d: assignedDate, ...ownLeg })}#${CALENDAR_OFFER_ID}`
      : null;
  // The undated page's verdict, for the view count: the assigned departure's
  // when it leads, else the usual answer the dek prints.
  const undatedKind: AnswerKind | null =
    invalid || answer || flown || !flight ? null : (assignedKind ?? usualAnswer(flight).kind);
  // Under an opening that already names two days, the odds for the others wait
  // for the list of flights they are weighed from, where the page has one.
  const oddsWithLatest = !legs && !!unheld && !!assigned && !!flight?.latestFlights?.length;

  // Beside the undated odds, in the dek or as "On other dates"; a dated
  // forecast's card draws its own.
  const undatedNote =
    !invalid && !answer && !flown && flight?.oddsNote ? (
      <OddsNoteLine
        note={flight.oddsNote}
        className="mx-auto mt-2 max-w-2xl text-sm text-secondary text-pretty"
      />
    ) : null;

  // The sooner departure worth a look-up: one listed as cancelled has its answer,
  // one that only may be is settled by the look-up alone.
  const lookUp =
    flight?.unheld?.find(
      (u) =>
        !u.cancelled?.confirmed && !flight.daySaid?.[unheldDateHref(flight.flightNumber, u)]?.found
    ) ?? null;
  // Under several flights, the check says which one's day it is.
  const lookUpOn = legs && lookUp ? (lookUp.origin === null ? lookUp.sameDayLeg : lookUp) : null;
  const lookUpLine = lookUp && fn && (
    <>
      <a id="check-unheld-date" href={unheldDateHref(fn, lookUp)} rel="nofollow" className={LINK}>
        {`Check ${lookUpOn ? `${lookUpOn.origin} → ${lookUpOn.destination} on ` : ""}${zonedDeparture(lookUp.expected, lookUp.zone).day}`}
      </a>{" "}
      {lookedUp ? <span id="next-flight-note">{LOOK_UP_NOTE}</span> : LOOK_UP_NOTE}
    </>
  );
  // Over several flights, the caveat that holds for each: a share is one plane's.
  const trust =
    legs || !assigned?.ahead
      ? SWAP_CAVEAT
      : wholeDates(
          unheld
            ? aheadOn(
                assigned.ahead.brief,
                zonedWeekdayName(assigned.departure, assigned.departureZone)
              )
            : assigned.ahead.brief
        );
  const askDaysOut = lookedUp ? flightDateWindow(lookedUp.next.date, nowSec)?.daysOut : undefined;
  // On the terms a dated page asks again on (refresh, above).
  const ask: NextFlightAsk | null =
    lookedUp && fn && askDaysOut !== undefined && askDaysOut <= 2
      ? nextFlightAsk(cfg, fn, lookedUp.next, flight?.unfinishedTypes ?? [], nowSec)
      : null;
  const latestOdds = oddsWithLatest && otherDates && (
    <>
      {otherDates}
      {flight?.oddsNote && (
        <>
          {" "}
          <OddsNoteText note={flight.oddsNote} />
        </>
      )}
    </>
  );

  // The undated page prints odds where its usual answer is the prediction: in
  // the dek, or as "On other dates" under an assigned departure's lead.
  const undatedOdds =
    !invalid && !answer && !flown && !!flight && usualAnswer(flight).basis === "flight_history";
  // A forecast's evidence goes straight under it: the departures it counts.
  const unlikely = !!answer?.unlikely || !!flight?.usualPlane;
  const latestUnderOdds =
    ((!!answer?.odds && !answer.firm && !flown && !dated?.body.error) || undatedOdds) &&
    !!flight?.oddsFromLatest &&
    !!flight.latestFlights &&
    oddsWeighAll(flight.latestFlights, pageNowSec);
  // Where the odds are the leg's, their n_observations counts the leg's draws
  // inside the window; every listed row is one of them (oddsWeighAll).
  const earlierWeighed =
    latestUnderOdds &&
    (flight?.prediction?.n_observations ?? 0) - (flight?.prediction?.n_planned ?? 0) >
      (flight?.latestFlights?.length ?? 0);
  // Beside a yes or no, never beside odds or a day we have no answer for: the score measures our reading of
  // the plane on the flight, which a forecast doesn't have yet. Nor beside an
  // answer that says how far to trust it hours ahead: the score compares two
  // readings of one moment, and follows no answer to the day of the flight.
  // Nor beside "Not confirmed", which is an answer our reading didn't settle.
  const score =
    !invalid &&
    !flown &&
    !answer?.ahead &&
    answer?.tone !== "unconfirmed" &&
    !assigned?.ahead &&
    !assigned?.unconfirmed &&
    !unheld
      ? flightScore
      : undefined;
  const firmAnswerShown = !!answer && answer.firm && !dated?.body.error;
  const crumbs = [
    { name: site.brand.title, path: "/" },
    { name: "Check a flight", path: "/check-flight" },
    ...(flight
      ? [{ name: flight.flightNumber, path: `/check-flight/${flight.flightNumber}` }]
      : []),
  ];

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={title}
        figure={
          flight && days.length > 0 ? (
            <DayList flight={flight} days={days} lookedUp={!!lookedUp} />
          ) : (
            legsLead
          )
        }
        dek={dek}
      >
        {/* One child or none: PageHeader wraps any truthy children in a
            spaced block, so a list of empty slots would print an empty one. */}
        {assigned ? (
          <>
            <p id="assignment-caveat" className="mx-auto max-w-2xl text-sm text-muted text-pretty">
              {lookUpLine}
              {lookUpLine && " "}
              {lookedUp ? <span id="next-flight-trust">{trust}</span> : trust}
              {legs ? ` ${oddsDated}` : otherDates && !oddsWithLatest ? ` ${otherDates}` : ""}
              {calendarHref && (
                <>
                  {" "}
                  <a href={calendarHref} rel="nofollow" className={LINK}>
                    {unheld || legs
                      ? `Add the ${assigned.origin} to ${assigned.destination} departure on ${zonedDeparture(assigned.departure, assigned.departureZone).date} to your calendar`
                      : `Add the ${zonedDeparture(assigned.departure, assigned.departureZone).date} departure to your calendar`}
                  </a>
                  {unheld || legs
                    ? "."
                    : ": the event changes if we see a different aircraft on the flight."}
                </>
              )}
            </p>
            {otherDates && !oddsWithLatest && undatedNote}
            {score && " "}
            {score && (
              <FlightScoreLine
                figures={score}
                className="mx-auto mt-2 max-w-2xl text-sm text-muted text-pretty"
              />
            )}
          </>
        ) : lookUpLine ? (
          <>
            <p className="mx-auto max-w-2xl text-sm text-muted text-pretty">
              {lookUpLine}
              {lookedUp && <span id="next-flight-trust" />}
            </p>
            {undatedNote}
          </>
        ) : (
          undatedNote
        )}
      </PageHeader>

      {flown && (
        <Section bare id="flown-answer">
          <FlownAnswerPanel flown={flown} nowSec={pageNowSec} />
        </Section>
      )}
      {flown && reports}
      {flown && access && (
        <Section title="If Starlink wasn't working for you" id="not-working">
          <NotWorkingNote
            access={access.access}
            freeHref={site.features.freePage ? "/is-starlink-free" : null}
          />
        </Section>
      )}

      {answer && !flown && (
        <Section bare>
          {swapAbove && <PlaneSwapNote id={swapId(swapAbove)} swap={swapAbove} />}
          <div
            id="flight-answer"
            aria-live="polite"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: renderFlightAnswer escapes every value
            dangerouslySetInnerHTML={{ __html: answer.html }}
          />
          {swapsBelow.map((swap) => (
            <PlaneSwapNote key={swap.leg?.dep ?? swap.to} id={swapId(swap)} swap={swap} below />
          ))}
          {firmAnswerShown && score && (
            <>
              {" "}
              <FlightScoreLine figures={score} />
            </>
          )}
          {extensionLine && <ExtensionLine />}
        </Section>
      )}
      {/* A forecast's departures sit straight under it on a wider screen. On a
          phone they would put the date box off the first screen, so there
          they follow the form. Each width renders its own copy in the order it
          shows (display:none drops the other from the tab order and from what
          a screen reader reads), so focus never jumps past the form and back. */}
      {latestUnderOdds && flight?.latestFlights && fn && (
        <LatestFlights
          site={site}
          fn={fn}
          flights={flight.latestFlights}
          covers={flight.covers}
          asked={flight.coversAsked}
          belowOdds={!unlikely}
          odds={latestOdds}
          earlierWeighed={earlierWeighed}
          nowSec={pageNowSec}
          className="max-sm:hidden"
        />
      )}
      {!flown && reports}

      <Section bare>
        {answer && <SectionTitle className="mb-3">Check another date or flight</SectionTitle>}
        <Panel>
          {invalid && (
            <InvalidQueryNotice
              invalid={invalid}
              example={flightExample}
              partnerRoute={PARTNER_TICKET_ROUTE[cfg.code]}
              shortName={shortName}
              showRoutePlanner={site.features.routePlannerPage}
              showFleet={site.features.fleetPage}
            />
          )}{" "}
          <FlightSearchForm
            site={site}
            id="check-flight-form"
            flightNumber={fn ?? typed}
            date={dated?.date ?? askedDate}
            prefillDate
            withScript={false}
          />
          <p className="mt-4 text-sm text-muted">
            <a href="/check-trip" className={LINK} id="check-flight-trip-link">
              Check every flight on a booking
            </a>
            {site.features.intentPages && (
              <>
                {" · "}
                <a href="/how-to-check" className={LINK}>
                  How the check works
                </a>
              </>
            )}
            {site.features.freePage && (
              <>
                {" · "}
                <a href="/is-starlink-free" className={LINK}>
                  Is Starlink Wi-Fi free?
                </a>
              </>
            )}
          </p>
        </Panel>
      </Section>
      {latestUnderOdds && flight?.latestFlights && fn && (
        <LatestFlights
          site={site}
          fn={fn}
          flights={flight.latestFlights}
          covers={flight.covers}
          asked={flight.coversAsked}
          belowOdds={!unlikely}
          odds={latestOdds}
          earlierWeighed={earlierWeighed}
          nowSec={pageNowSec}
          id="latest-flights-phone"
          className="sm:hidden"
        />
      )}

      {flight && (
        <FlightFactBlocks
          site={site}
          flight={flight}
          latestShown={latestUnderOdds}
          latestOdds={latestOdds}
          day={ctx && !datePassed(ctx) ? ctx.date : null}
          account={
            !invalid && !answer && briefAnswer(flight, names)
              ? wholeDates(flight.typeRule?.aircraft ?? "")
              : null
          }
        />
      )}
      {!flight && popular.length > 0 && (
        <Section bare>
          <PopularFlightsLinks flights={popular} airlineName={cfg.name} />
        </Section>
      )}

      <Section title="Other ways to check">
        <ul className="space-y-2 text-sm leading-relaxed text-secondary">
          <li>
            Know your tail number? Search it on the{" "}
            {site.features.fleetPage ? (
              // Its Find box takes any plane we track; the homepage's lists some.
              <a href="/fleet" className={LINK}>
                fleet page
              </a>
            ) : (
              <a href="/" className={LINK}>
                homepage
              </a>
            )}
            .
          </li>{" "}
          {site.features.chromeExtension && (
            <li className={extensionLine ? HIDDEN_WHERE_EXTENSION_LINE : undefined}>
              Shopping on Google Flights? The free{" "}
              <a href="/chrome" className={LINK}>
                Chrome extension
              </a>{" "}
              marks {shortName} flights that have Starlink.
            </li>
          )}{" "}
          {flight && site.features.fleetPage && (
            <li>
              See every {airlineName} aircraft on the{" "}
              <a href="/fleet" className={LINK}>
                fleet page
              </a>
              .
            </li>
          )}
        </ul>
      </Section>

      <Faq items={faq} structuredData={!noindex} />

      <JsonLd data={breadcrumbJsonLd(host, crumbs)} />
      {dated && (
        <script
          type="application/json"
          id="check-flight-config"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
          dangerouslySetInnerHTML={{
            __html: scriptSafeJson({
              ...ctx,
              zoneFor: undefined,
              nowSec: undefined,
              refresh,
              ...(lookUpLegs ? { lookUpLegs } : {}),
              zones:
                refresh || lookUpLegs
                  ? zonesForPage([
                      ctx?.origin,
                      dated.leg?.destination,
                      ...(dated.body.flights ?? []).flatMap((f) => [
                        f.departure_airport,
                        f.arrival_airport,
                      ]),
                      ...(dated.body.fallback?.segments ?? []).flatMap((g) => [
                        g.origin,
                        g.destination,
                      ]),
                      ...(flight?.routes ?? []).flatMap((r) => [
                        r.departure_airport,
                        r.arrival_airport,
                      ]),
                    ])
                  : {},
              ...(seen ? { seen } : {}),
              ...(viewKind ? { kind: viewKind } : {}),
              ...(viewMiss ? { miss: viewMiss } : {}),
            }),
          }}
        />
      )}
      {undatedKind && (
        <script
          type="application/json"
          id="check-flight-undated"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
          dangerouslySetInnerHTML={{
            __html: scriptSafeJson({ kind: undatedKind, ...(ask ? { ask } : {}) }),
          }}
        />
      )}
      <ClientScriptTag name="check-flight" />
    </PageShell>
  );
}
